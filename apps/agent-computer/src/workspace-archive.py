"""Transfers one workspace volume through a networkless helper."""

import base64
import json
import os
import stat
import sys


DIRECTORY_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
ARCHIVE_VERSION = 2


def emit(record):
    print(json.dumps(record, separators=(",", ":")))


def archive_name(name):
    # Each component goes to a separate syscall. The filesystem enforces its own NAME_MAX.
    if not 1 <= len(name) <= 4095 or name in (b".", b"..") or b"/" in name or b"\0" in name:
        raise ValueError()
    return name


def scan_directory(fd):
    before = os.fstat(fd)
    with os.scandir(fd) as entries:
        names = sorted(os.fsencode(entry.name) for entry in entries)
    return fd, before, iter(names)


def export_workspace(directory):
    # Version 2 records carry one Linux filename and its depth, without a full path limit.
    emit(dict(version=ARCHIVE_VERSION))
    root = os.open(directory, DIRECTORY_FLAGS)
    stack = []
    try:
        stack.append(scan_directory(root))
        while stack:
            parent, before, names = stack[-1]
            name = next(names, None)
            if name is None:
                if os.fstat(parent).st_ctime_ns != before.st_ctime_ns:
                    raise ValueError()
                if parent != root:
                    os.close(parent)
                stack.pop()
                continue

            info = os.stat(name, dir_fd=parent, follow_symlinks=False)
            entry = dict(name=base64.b64encode(name).decode("ascii"),
                         depth=len(stack) - 1, mode=stat.S_IMODE(info.st_mode) & 0o777)
            if stat.S_ISDIR(info.st_mode):
                child = os.open(name, DIRECTORY_FLAGS, dir_fd=parent)
                try:
                    frame = scan_directory(child)
                    if frame[1].st_ino != info.st_ino:
                        raise ValueError()
                except BaseException:
                    os.close(child)
                    raise
                stack.append(frame)
                emit(dict(entry, type="directory"))
            elif stat.S_ISREG(info.st_mode) and info.st_nlink == 1:
                flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
                with os.fdopen(os.open(name, flags, dir_fd=parent), "rb") as file:
                    opened = os.fstat(file.fileno())
                    if not stat.S_ISREG(opened.st_mode) or opened.st_nlink != 1 or opened.st_ino != info.st_ino:
                        raise ValueError()
                    emit(dict(entry, type="file", size=opened.st_size))
                    for chunk in iter(lambda: file.read(64 * 1024), b""):
                        emit(dict(data=base64.b64encode(chunk).decode("ascii")))
                    if os.fstat(file.fileno()).st_ctime_ns != opened.st_ctime_ns:
                        raise ValueError()
    finally:
        for fd, _, _ in reversed(stack[1:]):
            os.close(fd)
        os.close(root)


def open_legacy_directory(root, parts):
    directory = os.dup(root)
    try:
        for part in parts:
            child = os.open(part, DIRECTORY_FLAGS, dir_fd=directory)
            os.close(directory)
            directory = child
        return directory
    except BaseException:
        os.close(directory)
        raise


def finish_directory(fd, mode):
    try:
        os.fchmod(fd, mode)
        os.fsync(fd)
    finally:
        os.close(fd)


class InsufficientSpace(Exception):
    pass


def restore_workspace(root):
    root = os.open(root, DIRECTORY_FLAGS)
    stack = []
    legacy_directories = []
    writer = None
    reserve = int(os.environ.get("FILE_FREE_SPACE_RESERVE_BYTES", 5 * 1024 ** 3))

    def ensure_space(size):
        space = os.fstatvfs(root)
        if space.f_bavail * space.f_frsize < reserve + size:
            raise InsufficientSpace()

    remaining = 0
    version = 1
    ended = False
    try:
        for index, line in enumerate(iter(lambda: sys.stdin.buffer.readline(90_001), b"")):
            if ended or len(line) > 90_000:
                raise ValueError()
            record = json.loads(line)
            if index == 0 and record == {"version": ARCHIVE_VERSION}:
                version = ARCHIVE_VERSION
                continue
            if "data" in record:
                chunk = base64.b64decode(record["data"], validate=True)
                if writer is None or not 0 < len(chunk) <= remaining:
                    raise ValueError()
                ensure_space(len(chunk))
                writer.write(chunk)
                remaining -= len(chunk)
                if remaining == 0:
                    writer.flush()
                    os.fsync(writer.fileno())
                    writer.close()
                    writer = None
                continue
            if remaining:
                raise ValueError()
            if record == {"end": True}:
                ended = True
                continue

            if version == ARCHIVE_VERSION:
                encoded = record["name"]
                name = archive_name(base64.b64decode(encoded, validate=True))
                depth = record["depth"]
                if base64.b64encode(name).decode("ascii") != encoded or type(depth) is not int or not 0 <= depth <= len(stack):
                    raise ValueError()
                while len(stack) > depth:
                    finish_directory(*stack.pop())
                parent = stack[-1][0] if stack else root
            else:
                parts = [archive_name(part) for part in os.fsencode(record["path"]).split(b"/")]
                name = parts[-1]
                parent = open_legacy_directory(root, parts[:-1])

            try:
                mode = record["mode"] & 0o777
                if record["type"] == "directory":
                    os.mkdir(name, mode=0o700, dir_fd=parent)
                    if version == ARCHIVE_VERSION:
                        stack.append((os.open(name, DIRECTORY_FLAGS, dir_fd=parent), mode))
                    else:
                        legacy_directories.append((parts, mode))
                elif record["type"] == "file":
                    remaining = record["size"]
                    if type(remaining) is not int or remaining < 0:
                        raise ValueError()
                    ensure_space(remaining)
                    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
                    writer = os.fdopen(os.open(name, flags, 0o600, dir_fd=parent), "wb")
                    os.fchmod(writer.fileno(), mode)
                    if remaining == 0:
                        os.fsync(writer.fileno())
                        writer.close()
                        writer = None
                else:
                    raise ValueError()
            finally:
                if version == 1:
                    os.close(parent)

        if not ended:
            raise ValueError()
        while stack:
            finish_directory(*stack.pop())
        for parts, mode in reversed(legacy_directories):
            finish_directory(open_legacy_directory(root, parts), mode)
        os.fsync(root)
    finally:
        if writer is not None:
            writer.close()
        for fd, _ in reversed(stack):
            os.close(fd)
        os.close(root)


if __name__ == "__main__":
    try:
        if sys.argv[1] == "export":
            export_workspace(sys.argv[2] if len(sys.argv) == 3 else "/workspace")
            emit(dict(end=True))
        elif sys.argv[1] == "restore":
            restore_workspace("/workspace")
        else:
            sys.exit(1)
    except InsufficientSpace:
        sys.exit(4)
    except Exception:
        sys.exit(1)

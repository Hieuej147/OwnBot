"""Transfers one workspace volume through a networkless helper."""

import base64
import json
import os
from pathlib import Path
import stat
import sys


def emit(record):
    print(json.dumps(record, separators=(",", ":")))


def export_workspace(directory):
    root = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        export_directory(root)
    finally:
        os.close(root)


def export_directory(directory, prefix=""):
    before = os.fstat(directory)
    with os.scandir(directory) as entries:
        names = sorted(entries, key=lambda item: item.name)
    for entry in names:
        path = prefix + entry.name
        info = os.stat(entry.name, dir_fd=directory, follow_symlinks=False)
        mode = stat.S_IMODE(info.st_mode) & 0o777
        if stat.S_ISDIR(info.st_mode):
            child = os.open(entry.name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=directory)
            try:
                if os.fstat(child).st_ino != info.st_ino:
                    raise ValueError()
                emit(dict(path=path, mode=mode, type="directory"))
                export_directory(child, path + "/")
            finally:
                os.close(child)
        elif stat.S_ISREG(info.st_mode) and info.st_nlink == 1:
            with os.fdopen(os.open(entry.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory), "rb") as file:
                opened = os.fstat(file.fileno())
                if not stat.S_ISREG(opened.st_mode) or opened.st_nlink != 1 or opened.st_ino != info.st_ino:
                    raise ValueError()
                emit(dict(path=path, mode=mode, type="file", size=opened.st_size))
                for chunk in iter(lambda: file.read(64 * 1024), b""):
                    emit(dict(data=base64.b64encode(chunk).decode("ascii")))
                if os.fstat(file.fileno()).st_ctime_ns != opened.st_ctime_ns:
                    raise ValueError()
    if os.fstat(directory).st_ctime_ns != before.st_ctime_ns:
        raise ValueError()


def restore_workspace(root):
    directories = []
    writer = None
    remaining = 0
    ended = False
    try:
        for line in sys.stdin.buffer:
            if ended or len(line) > 90_000:
                raise ValueError()
            record = json.loads(line)
            if "data" in record:
                chunk = base64.b64decode(record["data"], validate=True)
                if writer is None or not 0 < len(chunk) <= remaining:
                    raise ValueError()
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
            relative = record["path"]
            parts = relative.split("/")
            if len(relative.encode()) > 1024 or any(part in ("", ".", "..") for part in parts) or "\\" in relative:
                raise ValueError()
            path = root.joinpath(*parts)
            mode = record["mode"] & 0o777
            if record["type"] == "directory":
                path.mkdir(mode=0o700)
                directories.append((path, mode))
            elif record["type"] == "file":
                remaining = record["size"]
                if remaining < 0:
                    raise ValueError()
                writer = path.open("xb")
                os.fchmod(writer.fileno(), mode)
                if remaining == 0:
                    os.fsync(writer.fileno())
                    writer.close()
                    writer = None
            else:
                raise ValueError()
        if not ended:
            raise ValueError()
        for path, mode in [*reversed(directories), (root, None)]:
            directory = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            try:
                if mode is not None:
                    os.fchmod(directory, mode)
                os.fsync(directory)
            finally:
                os.close(directory)
    finally:
        if writer is not None:
            writer.close()


if __name__ == "__main__":
    try:
        workspace = Path("/workspace")
        if sys.argv[1] == "export":
            export_workspace(workspace)
            emit(dict(end=True))
        elif sys.argv[1] == "restore":
            restore_workspace(workspace)
        else:
            sys.exit(1)
    except Exception:
        sys.exit(1)

#!/usr/bin/python3 -I
"""Launch an app from the image catalog, optionally on a broker-staged document."""

import ctypes
import errno
import json
import os
import platform
import re
import stat
import subprocess
import sys
from pathlib import Path

CATALOG = "/opt/ownbot/packages/contracts/src/desktop-apps.json"
DESKTOP = Path("/var/lib/ownbot-desktop")
VIEWS = DESKTOP / "document-views"
APP_HOME = DESKTOP / "app-home"
SYSTEM_PATH = "/usr/local/bin:/usr/bin:/bin"
OFFICE = "/usr/lib/libreoffice/program"
LOADERS = {"x86_64": "/lib64/ld-linux-x86-64.so.2", "aarch64": "/lib/ld-linux-aarch64.so.1"}

# Landlock rights from linux/landlock.h.
EXECUTE, WRITE_FILE, READ_FILE, READ_DIR = 1, 2, 4, 8
TRUNCATE = 1 << 14
READ = READ_FILE | READ_DIR
CREATE_RULESET, ADD_RULE, RESTRICT_SELF = 444, 445, 446


class Ruleset(ctypes.Structure):
    _fields_ = [("fs", ctypes.c_uint64), ("net", ctypes.c_uint64), ("scoped", ctypes.c_uint64)]


class PathRule(ctypes.Structure):
    _pack_ = 1
    _fields_ = [("access", ctypes.c_uint64), ("parent", ctypes.c_int32)]


def confine():
    """Keep a document app away from the browser profile and other programs.

    The apps share the browser's user. Without this, a file dialog could read the profile, and a
    saved launcher or a link could start a program that outlives the desktop action.
    Kernels without Landlock (gVisor) get the same paths through namespaces instead.
    """
    libc = ctypes.CDLL(None, use_errno=True)

    def call(number, *args):
        result = libc.syscall(ctypes.c_long(number), *args)
        if result < 0:
            raise OSError(ctypes.get_errno(), "Landlock is unavailable")
        return result

    try:
        version = call(CREATE_RULESET, None, ctypes.c_size_t(0), ctypes.c_uint32(1))
    except OSError as error:
        if error.errno not in (errno.ENOSYS, errno.EOPNOTSUPP):
            raise
        confine_with_namespaces(libc)
        return
    everything = (1 << 13) - 1 | (1 << 13 if version >= 2 else 0) | (TRUNCATE if version >= 3 else 0)
    # Newer kernels can also refuse TCP and signals. Abstract sockets stay open: X11 clients use them.
    rules = Ruleset(everything, 3 if version >= 4 else 0, 2 if version >= 6 else 0)
    size = 24 if version >= 6 else 16 if version >= 4 else 8
    ruleset = call(CREATE_RULESET, ctypes.byref(rules), ctypes.c_size_t(size), ctypes.c_uint32(0))
    file_write = READ_FILE | WRITE_FILE | TRUNCATE
    full = everything & ~EXECUTE
    for path, access in (
        *((path, READ) for path in ("/usr", "/etc", "/proc", "/var/cache/fontconfig", VIEWS)),
        *((path, full) for path in (APP_HOME, "/tmp", "/dev/shm")),
        *((path, file_write) for path in ("/dev/null", "/dev/zero", "/dev/urandom")),
        (os.environ["XAUTHORITY"], READ_FILE),
        (OFFICE, READ | EXECUTE),
        ("/usr/bin/mousepad", READ_FILE | EXECUTE),
        (LOADERS[platform.machine()], READ_FILE | EXECUTE),
    ):
        parent = os.open(path, os.O_PATH | os.O_CLOEXEC)
        rule = PathRule(access & everything, parent)
        call(ADD_RULE, ctypes.c_int(ruleset), ctypes.c_int(1), ctypes.byref(rule), ctypes.c_uint32(0))
        os.close(parent)
    if libc.prctl(38, 1, 0, 0, 0) != 0:  # PR_SET_NO_NEW_PRIVS
        raise OSError(ctypes.get_errno(), "Could not drop privileges")
    call(RESTRICT_SELF, ctypes.c_int(ruleset), ctypes.c_uint32(0))
    os.close(ruleset)


# Namespace and mount constants from linux/sched.h and linux/mount.h.
CLONE_NEWNS, CLONE_NEWUSER, CLONE_NEWPID, CLONE_NEWNET = 0x20000, 0x10000000, 0x20000000, 0x40000000
MS_RDONLY, MS_NOSUID, MS_NODEV, MS_NOEXEC, MS_REMOUNT, MS_BIND, MS_REC, MS_PRIVATE = (
    1, 2, 4, 8, 32, 4096, 16384, 1 << 18)
SAFE = MS_NOSUID | MS_NODEV | MS_NOEXEC
# statvfs flags that a bind remount inside a user namespace must keep.
LOCKED_FLAGS = MS_RDONLY | MS_NOSUID | MS_NODEV | MS_NOEXEC | 1024 | 2048
UID = GID = 1001
# Directories the Landlock rules deny as a whole. Each becomes an empty, unlistable tmpfs.
HIDDEN = ("/workspace", "/home", "/root", "/run", "/srv", "/mnt", "/media", "/sys")


def confine_with_namespaces(libc):
    """Give a document app the view its Landlock rules allow, using namespaces.

    The app sees /usr and /etc read-only, the staged documents read-only, and writable /tmp,
    /dev/shm and app home without exec. /opt, /var and /dev keep only the entries the rules allow,
    so the browser profile, the session and provider files are absent. It has no network, and its
    PID namespace ends with it, so a program it starts stays confined and cannot outlive it.
    The calling process waits for the app and exits with its status.
    """
    def check(result, action):
        if result < 0:
            raise OSError(ctypes.get_errno(), f"Could not {action}")

    def mount(source, target, kind, flags, data=None):
        check(libc.mount(source and source.encode(), target.encode(), kind and kind.encode(),
                         ctypes.c_ulong(flags), data and data.encode()), f"mount {target}")

    check(libc.unshare(CLONE_NEWUSER | CLONE_NEWNS | CLONE_NEWPID | CLONE_NEWNET), "unshare")
    for path, value in (("/proc/self/setgroups", "deny"), ("/proc/self/uid_map", f"{UID} {UID} 1"),
                        ("/proc/self/gid_map", f"{GID} {GID} 1")):
        with open(path, "w", encoding="ascii") as target:
            target.write(value)
    child = os.fork()
    if child:
        # Popen waits for its error pipe to close. Only the app may keep inherited descriptors.
        os.closerange(3, os.sysconf("SC_OPEN_MAX"))
        while True:
            try:
                _, status = os.waitpid(child, 0)
                break
            except InterruptedError:
                continue
        code = os.waitstatus_to_exitcode(status)
        os._exit(code if code >= 0 else 128 - code)

    # PID 1 of the new namespace: the app replaces this process after the mounts.
    try:
        mount(None, "/", None, MS_REC | MS_PRIVATE)

        def bind(source_fd, target, flags):
            mount(f"/proc/self/fd/{source_fd}", target, None, MS_BIND)
            kept = os.statvfs(target).f_flag & LOCKED_FLAGS
            mount(None, target, None, MS_REMOUNT | MS_BIND | kept | flags)

        def keep_only(root, kept):
            """Replace root with a tmpfs that holds only the kept paths, bound from the original."""
            sources = [(os.open(path, os.O_PATH | os.O_CLOEXEC), path, flags) for path, flags in kept]
            mount("tmpfs", root, "tmpfs", MS_NOSUID | MS_NODEV | MS_NOEXEC, "mode=0700,size=64k")
            parents = set()
            for fd, path, flags in sources:
                parent = os.path.dirname(path)
                os.makedirs(parent, mode=0o700, exist_ok=True)
                while parent != root:
                    parents.add(parent)
                    parent = os.path.dirname(parent)
                if stat.S_ISDIR(os.fstat(fd).st_mode):
                    os.mkdir(path, 0o700)
                else:
                    os.close(os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600))
                bind(fd, path, flags)
                os.close(fd)
            # Traversable but not listable, like a Landlock path the rules do not allow.
            for path in (*parents, root):
                os.chmod(path, 0o111)
            mount(None, root, None, MS_REMOUNT | MS_RDONLY | MS_NOSUID | MS_NODEV | MS_NOEXEC)

        for path in HIDDEN:
            if os.path.isdir(path) and not os.path.islink(path):
                keep_only(path, ())
        keep_only("/opt", ((os.environ["XAUTHORITY"], MS_RDONLY | SAFE),))
        keep_only("/var", (("/var/cache/fontconfig", MS_RDONLY | SAFE), (str(VIEWS), MS_RDONLY | SAFE),
                           (str(APP_HOME), SAFE)))
        keep_only("/dev", (*((path, MS_NOSUID | MS_NOEXEC) for path in ("/dev/null", "/dev/zero", "/dev/urandom")),
                           ("/dev/shm", SAFE)))
        for path in ("/tmp",):
            fd = os.open(path, os.O_PATH | os.O_CLOEXEC)
            bind(fd, path, SAFE)
            os.close(fd)
        mount("proc", "/proc", "proc", SAFE)
        # Drop every capability the user namespace granted before the app runs.
        for capability in range(64):
            present = libc.prctl(24, capability, 0, 0, 0)  # PR_CAPBSET_READ
            if present < 0 and ctypes.get_errno() == errno.EINVAL:
                break
            check(present, "read the capability bounding set")
            if present:
                check(libc.prctl(25, capability, 0, 0, 0), "drop a capability")  # PR_CAPBSET_DROP

        class CapHeader(ctypes.Structure):
            _fields_ = [("version", ctypes.c_uint32), ("pid", ctypes.c_int)]

        empty = (ctypes.c_uint32 * 6)()
        check(libc.capset(ctypes.byref(CapHeader(0x20080522, 0)), empty), "drop capabilities")
        check(libc.prctl(38, 1, 0, 0, 0), "drop privileges")  # PR_SET_NO_NEW_PRIVS
    except BaseException:
        os._exit(126)


def document_app_env():
    return {
        "PATH": SYSTEM_PATH, "HOME": str(APP_HOME), "LANG": os.environ.get("LANG", "C.UTF-8"),
        "DISPLAY": os.environ["DISPLAY"], "XAUTHORITY": os.environ["XAUTHORITY"],
        "XDG_RUNTIME_DIR": str(APP_HOME), "GSETTINGS_BACKEND": "memory", "NO_AT_BRIDGE": "1",
        "SAL_USE_VCLPLUGIN": "gtk3",
    }


def launch(catalog, app, document=None):
    entry = catalog[app]
    argv = list(entry["argv"])
    if document is not None:
        path = Path(document)
        if (not entry["acceptsDocument"] or path.parent.parent != VIEWS
                or not re.fullmatch(r"view-[A-Za-z0-9]+", path.parent.name)
                or not re.fullmatch(r"document(?:\.[a-z0-9]{1,12})?", path.name)
                or path.resolve(strict=True) != path
                or not stat.S_ISREG(path.lstat().st_mode)):
            raise ValueError("Invalid staged document")
        if argv[0].startswith(OFFICE):
            argv.append("--view")
        argv.append(document)
    if app == "browser":
        options = {"env": {**os.environ, "PATH": SYSTEM_PATH}, "cwd": str(DESKTOP / "home")}
    else:
        APP_HOME.mkdir(mode=0o700, exist_ok=True)
        options = {"env": document_app_env(), "cwd": str(APP_HOME), "preexec_fn": confine}
    child = subprocess.Popen(argv, start_new_session=True, stdin=subprocess.DEVNULL,
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, **options)
    try:
        return child.wait(timeout=3 if app == "browser" else 0.3)
    except subprocess.TimeoutExpired:
        return 0


def main(args):
    with open(CATALOG, encoding="utf-8") as source:
        catalog = json.load(source)
    if args == ["--menu"]:
        print("[begin] (OwnBot)")
        for app, entry in catalog.items():
            print(f'  [exec] ({entry["label"]}) {{/usr/local/bin/ownbot-open-app {app}}}')
        print("[end]")
        return 0
    if os.getuid() != 1001 or os.getgid() != 1001 or len(args) not in (1, 2):
        return 2
    try:
        return launch(catalog, *args)
    except (KeyError, ValueError, OSError, subprocess.SubprocessError):
        return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

#!/usr/bin/python3 -I
"""Launch an app from the image catalog, optionally on a broker-staged document."""

import ctypes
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
    """
    libc = ctypes.CDLL(None, use_errno=True)

    def call(number, *args):
        result = libc.syscall(ctypes.c_long(number), *args)
        if result < 0:
            raise OSError(ctypes.get_errno(), "Landlock is unavailable")
        return result

    version = call(CREATE_RULESET, None, ctypes.c_size_t(0), ctypes.c_uint32(1))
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

"""A subreaper keeps a managed shell's detached descendants under one lifetime."""

import ctypes
import os
import signal
import subprocess
import sys
import time


cancelled = False


def stop(_signal, _frame):
    global cancelled
    cancelled = True


libc = ctypes.CDLL(None, use_errno=True)
if libc.prctl(36, 1, 0, 0, 0) != 0:  # PR_SET_CHILD_SUBREAPER
    sys.exit(125)
signal.signal(signal.SIGTERM, stop)
path, *command = sys.argv[1:]
child = subprocess.Popen(["/bin/bash", "--noprofile", "--norc", *command],
                         env={**os.environ, "PATH": path},
                         pass_fds=(3,) if command[0] == "/proc/self/fd/3" else ())
while not cancelled and child.poll() is None:
    time.sleep(0.02)

# A daemon that calls setsid or double-forks is still reparented here. Kill and reap each
# direct child, then repeat as their descendants are adopted, before reporting completion.
deadline = time.monotonic() + 1.5
while time.monotonic() < deadline:
    with open(f"/proc/self/task/{os.getpid()}/children", encoding="ascii") as listing:
        children = listing.read().split()
    for pid in children:
        try:
            os.kill(int(pid), signal.SIGKILL)
        except ProcessLookupError:
            pass
    try:
        while os.waitpid(-1, os.WNOHANG)[0]:
            pass
    except ChildProcessError:
        code = 143 if cancelled else child.returncode
        sys.exit(128 - code if code < 0 else code)
    time.sleep(0.01)
sys.exit(125)

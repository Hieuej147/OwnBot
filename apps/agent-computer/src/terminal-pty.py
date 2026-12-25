"""Bridge length-prefixed input and resize messages to a Linux PTY."""

import ctypes
import errno
import fcntl
import os
import pty
import select
import signal
import struct
import sys
import termios


def stop(_number, _frame):
    raise SystemExit(0)


def resize(master, rows, columns):
    if 0 < rows <= 1000 and 0 < columns <= 1000:
        fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", rows, columns, 0, 0))


def bridge(pid, master):
    os.set_blocking(master, False)
    resize(master, 24, 80)
    buffered = bytearray()
    pending = b""
    while True:
        # Drain complete messages in order. Stop pulling input when the PTY applies backpressure.
        while not pending and len(buffered) >= 2:
            size = int.from_bytes(buffered[:2], "big")
            if not 1 <= size <= 16385:
                return
            if len(buffered) < size + 2:
                break
            kind, body = buffered[2], bytes(buffered[3:size + 2])
            del buffered[:size + 2]
            if kind == 0:
                pending = body
            elif kind == 1 and len(body) == 4:
                columns, rows = struct.unpack(">HH", body)
                resize(master, rows, columns)
            else:
                return
        readable, writable, _ = select.select([master] if pending else [master, 0], [master] if pending else [], [], 1)
        if not readable and not writable and os.waitid(os.P_PID, pid, os.WEXITED | os.WNOHANG | os.WNOWAIT):
            return
        if 0 in readable:
            data = os.read(0, 16384)
            if not data:
                return
            buffered.extend(data)
        if master in readable:
            try:
                output = os.read(master, 16384)
            except OSError as error:
                if error.errno == errno.EIO:
                    return
                raise
            if not output:
                return
            while output:
                output = output[os.write(1, output):]
        if master in writable:
            try:
                pending = pending[os.write(master, pending):]
            except BlockingIOError:
                pass


def main():
    if (os.getuid(), os.getgid(), os.geteuid(), os.getegid()) != (1000, 1000, 1000, 1000):
        raise SystemExit(1)
    # Daemons the shell starts (tmux new -d) are reparented here, so they stay the Terminal's.
    if ctypes.CDLL(None, use_errno=True).prctl(36, 1, 0, 0, 0) != 0:  # PR_SET_CHILD_SUBREAPER
        raise SystemExit(1)
    # Block termination across the fork so the parent always installs its cleanup first.
    signal.signal(signal.SIGTERM, stop)
    blocked = signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGTERM})
    pid, master = pty.fork()
    if pid == 0:
        signal.signal(signal.SIGTERM, signal.SIG_DFL)
        signal.pthread_sigmask(signal.SIG_SETMASK, blocked)
        os.execve("/bin/bash", ["bash", "--noprofile", "--norc", "-i"], {**os.environ, "PATH": sys.argv[1]})
    try:
        signal.pthread_sigmask(signal.SIG_SETMASK, blocked)
        bridge(pid, master)
    finally:
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        # Job control can give the foreground command its own process group.
        try:
            foreground = os.tcgetpgrp(master)
        except OSError:
            foreground = -1
        for group in {foreground, pid} - {0, -1}:
            try:
                os.killpg(group, signal.SIGKILL)
            except ProcessLookupError:
                pass
        try:
            os.kill(pid, signal.SIGKILL)  # Also covers disconnect before the child has called setsid.
        except ProcessLookupError:
            pass
        os.close(master)
        os.waitpid(pid, 0)
        # The viewer's terminal ends here. Stay the daemons' parent until they exit.
        os.close(0)
        os.close(1)
        while True:
            try:
                os.wait()
            except ChildProcessError:
                break
            except InterruptedError:
                continue


if __name__ == "__main__":
    main()

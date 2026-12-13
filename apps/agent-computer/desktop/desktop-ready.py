#!/usr/bin/python3 -I
# Adapted from Rakazo (infra/sandboxes/supervisor/src/readiness.ts), Apache-2.0. Modified by OwnBot contributors.
"""Check the X server, window manager, VNC server and noVNC HTTP server."""

import http.client
import os
import socket
import subprocess
import sys


def check_desktop():
    os.environ.setdefault("DISPLAY", ":1")
    for command in ("/usr/bin/xdpyinfo", "/usr/bin/wmctrl"):
        args = [command, "-m"] if command.endswith("wmctrl") else [command]
        subprocess.run(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True, timeout=2)
    if os.environ.get("OWNBOT_MANAGED_DESKTOP") == "1":
        for mode in ("view", "control"):
            with socket.socket(socket.AF_UNIX) as vnc:
                vnc.settimeout(2)
                vnc.connect(f"/opt/ownbot/desktop-run/session/{mode}.rfb")
                check_vnc(vnc)
    else:
        with socket.create_connection(("127.0.0.1", 5900), timeout=2) as vnc:
            check_vnc(vnc)
    connection = http.client.HTTPConnection("127.0.0.1", 6080, timeout=2)
    try:
        connection.request("GET", "/embed.html")
        with connection.getresponse() as response:
            if response.status != 200:
                raise RuntimeError("noVNC did not serve embed.html")
    finally:
        connection.close()


def check_vnc(vnc):
    with vnc.makefile("rb") as stream:
        if not stream.read(12).startswith(b"RFB "):
            raise RuntimeError("VNC did not return an RFB greeting")


if __name__ == "__main__":
    try:
        check_desktop()
    except (OSError, subprocess.SubprocessError, http.client.HTTPException, RuntimeError) as error:
        sys.exit(f"Desktop is not ready: {error}")

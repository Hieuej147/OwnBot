#!/usr/bin/env python3
"""Check a local production edge image on two isolated Docker networks."""

import argparse
import signal
import subprocess
import sys
from uuid import uuid4

from deployment import DOCKER, DOCKER_ENV, HERE


TRUSTED = "173.245.48"
OUTSIDE = "192.0.2"
FIXTURE = "/edge-proxy-fixture.mjs"
HELPER_IMAGE = next(line.removeprefix("ARG NODE_RUNTIME=") for line in
                    (HERE / "Dockerfile").read_text().splitlines() if line.startswith("ARG NODE_RUNTIME="))


def docker(*args, check=True):
    return subprocess.run((*DOCKER, *args), env=DOCKER_ENV, stdin=subprocess.DEVNULL,
                          capture_output=True, text=True, timeout=60, check=check)


class Smoke:
    def __init__(self, image):
        self.image = image
        self.prefix = f"ownbot-edge-smoke-{uuid4().hex}"
        self.label = f"ownbot.edge-smoke={self.prefix}"
        self.trusted = f"{self.prefix}-cloudflare"
        self.outside = f"{self.prefix}-outside"
        self.data = f"{self.prefix}-data"

    def run(self, name, *args, check=True):
        return docker("run", "--pull=never", "--name", f"{self.prefix}-{name}", "--label", self.label,
                      *args, check=check)

    def cleanup(self):
        failed = False
        for kind, options, field, remove in (
            ("container", ("--all",), "Names", ("--force",)),
            ("network", (), "Name", ()),
            ("volume", (), "Name", ()),
        ):
            try:
                listing = docker(kind, "ls", *options, "--filter", f"label={self.label}",
                                 "--format", "{{." + field + "}}")
                names = [name for name in listing.stdout.splitlines() if name.startswith(f"{self.prefix}-")]
                if names:
                    docker(kind, "rm", *remove, *names)
            except (OSError, subprocess.SubprocessError):
                print(f"Could not clean up {kind} resources for {self.prefix}.", file=sys.stderr)
                failed = True
        return not failed

    def fixture_mounts(self):
        return ("--mount", f"type=bind,src={HERE / 'edge-proxy-fixture.mjs'},dst={FIXTURE},readonly",
                "--mount", f"type=volume,src={self.data},dst=/data,readonly")

    def probe(self, mode, network, subnet, check, expected=""):
        self.run(f"{mode}-{check}-{subnet}", "--rm", "--network", network, "--ip", f"{subnet}.20",
                 *self.fixture_mounts(), HELPER_IMAGE, "node", FIXTURE, check, f"{subnet}.10", expected)

    def check_mode(self, mode):
        edge = f"{self.prefix}-{mode}"
        upstream = f"{self.prefix}-{mode}-upstream"
        self.run(mode, "--detach", "--network", self.trusted, "--ip", f"{TRUSTED}.10",
                 "--cap-drop=ALL", "--cap-add=NET_BIND_SERVICE", "--cap-add=SETUID", "--cap-add=SETGID",
                 "--security-opt=no-new-privileges:true", "--read-only", "--tmpfs", "/config:uid=10001,gid=10001",
                 "--mount", f"type=volume,src={self.data},dst=/data",
                 "--env", "OWNBOT_HOST=localhost", "--env", f"OWNBOT_EDGE_PROXY={mode}", self.image)
        docker("network", "connect", "--ip", f"{OUTSIDE}.10", self.outside, edge)
        self.run(f"{mode}-upstream", "--detach", "--network", f"container:{edge}", *self.fixture_mounts(),
                 HELPER_IMAGE, "node", FIXTURE, "serve")
        docker("exec", upstream, "node", FIXTURE, "health", "127.0.0.1")

        if mode == "cloudflare":
            self.probe(mode, self.trusted, TRUSTED, "proxy", "198.51.100.7")
            self.probe(mode, self.outside, OUTSIDE, "blocked")
        else:
            self.probe(mode, self.outside, OUTSIDE, "proxy", f"{OUTSIDE}.20")
            self.probe(mode, self.trusted, TRUSTED, "proxy", f"{TRUSTED}.20")
        docker("container", "rm", "--force", upstream, edge)

    def check(self):
        for image in (self.image, HELPER_IMAGE):
            docker("image", "inspect", image)
        for network, subnet in ((self.trusted, TRUSTED), (self.outside, OUTSIDE)):
            docker("network", "create", "--internal", "--label", self.label, "--subnet", f"{subnet}.0/24", network)
        docker("volume", "create", "--label", self.label, self.data)
        self.check_mode("cloudflare")
        self.check_mode("direct")
        result = self.run("invalid", "--rm", "--network=none", "--env", "OWNBOT_HOST=localhost",
                          "--env", "OWNBOT_EDGE_PROXY=../direct", self.image, check=False)
        if result.returncode != 1 or "OWNBOT_EDGE_PROXY must be direct or cloudflare" not in result.stderr:
            raise RuntimeError("The edge image did not reject an invalid proxy mode.")


def interrupted(_number, _frame):
    raise KeyboardInterrupt


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--edge-image", required=True, help="locally built production edge image")
    smoke = Smoke(parser.parse_args().edge_image)
    signal.signal(signal.SIGTERM, interrupted)
    succeeded = False
    try:
        smoke.check()
        succeeded = True
    except subprocess.CalledProcessError as error:
        print(error.stderr or error.stdout or str(error), file=sys.stderr)
    except (OSError, subprocess.TimeoutExpired, RuntimeError) as error:
        print(error, file=sys.stderr)
    except KeyboardInterrupt:
        print("Edge proxy smoke check interrupted.", file=sys.stderr)
    finally:
        signal.signal(signal.SIGINT, signal.SIG_IGN)
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        cleaned = smoke.cleanup()
    if succeeded and cleaned:
        print("Edge proxy smoke check passed in Cloudflare and direct modes.")
        return 0
    return 1


if __name__ == "__main__":
    sys.exit(main())

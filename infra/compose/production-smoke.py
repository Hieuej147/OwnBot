#!/usr/bin/env python3
"""Smoke-check a live deployment or prove both Compose files on a disposable staging VM."""

import hashlib
import json
import re
import secrets
import subprocess
import time
from pathlib import Path
from uuid import uuid4

from deployment import (APP_LOGIN, CURL, DOCKER, HERE, HOSTNAME, PRODUCTION, PSQL, UP, Compose,
                        ProofArguments, ProofError, Target, command, exclusive, execute, https)


SUPERVISOR = "http://127.0.0.1:4300/health"
STATUS = ("--output", "/dev/null", "--write-out", "%{http_code}")


def wait_for(probe, timeout, failure):
    deadline = time.monotonic() + timeout
    while True:
        try:
            if probe():
                return
        except ProofError:
            pass
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise ProofError(failure)
        time.sleep(min(1, remaining))


def probe_status(args, code):
    return command(args, "HTTP health probe failed.", timeout=7) == code


def supervisor_ready():
    response = command((*CURL, "--write-out", "\n%{http_code}", SUPERVISOR),
                       "Supervisor health probe failed.", timeout=7)
    body, _, status = response.rpartition("\n")
    try:
        state = json.loads(body)
    except ValueError:
        return False
    return status == "200" and isinstance(state, dict) and state.get("ready") is True


def check_container(target, service, template, expected, failure):
    containers = target.run("ps", "--all", "--quiet", service, failure=failure).splitlines()
    if not containers or any(not re.fullmatch(r"[a-f0-9]+", container) for container in containers):
        raise ProofError(failure)
    status = command((*DOCKER, "container", "inspect", "--format", template, *containers), failure)
    if status.splitlines() != [expected] * len(containers):
        raise ProofError(failure)


def api_status(target):
    return target.run("exec", "-T", "api", "node", "-e",
                      "fetch('http://127.0.0.1:3000/health').then(r=>console.log(r.status))",
                      failure="API container health probe failed.", timeout=7)


def check_process_identity(target, service, expected):
    program = '/^Uid:/ { uid=$2 } /^CapEff:/ { caps=$2 } /^NoNewPrivs:/ { nnp=$2 } END { print uid ":" caps ":" nnp }'
    failure = f"{service} did not use the expected runtime user and privileges."
    if target.run("exec", "-T", service, "awk", program, "/proc/1/status", failure=failure) != expected:
        raise ProofError(failure)


def create_device_credential(target):
    # Use the real device-auth path with a synthetic member in this project's empty database.
    token = "obd_" + secrets.token_urlsafe(32)
    digest = hashlib.sha256(token.encode()).hexdigest()
    sql = f"""
WITH smoke_user AS (
  INSERT INTO public.users (email) VALUES ('ownbot-smoke-{uuid4()}@example.invalid') RETURNING id
), smoke_role AS (
  INSERT INTO public.user_roles (user_id, role) SELECT id, 'member' FROM smoke_user
)
INSERT INTO public.host_device_keys (user_id, name, key_hash, expires_at)
SELECT id, 'Deployment smoke', '{digest}', now() + interval '5 minutes' FROM smoke_user;
"""
    command(target.app_db(*PSQL, *APP_LOGIN, "--single-transaction", "--file=-"),
            "Could not prepare the disposable SSE device credential.", input=sql.encode())
    return token


def headers(stream):
    status = stream.readline(2048).split()
    fields = {}
    for _ in range(40):
        line = stream.readline(2048)
        if line in (b"\n", b"\r\n"):
            return (status[1] if len(status) >= 2 else b""), fields
        key, separator, value = line.partition(b":")
        if not separator:
            break
        fields[key.lower()] = value.strip().lower()
    return b"", {}


def check_sse(host, token):
    args = https(host, "/api/events", "--include", "--no-buffer", "--header", "@-",
                 "--header", "Accept: text/event-stream")
    with subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as curl:
        try:
            # curl gets the credential via its stdin, leaving it out of the command line and logs.
            curl.stdin.write(f"Authorization: Bearer {token}\n".encode())
            curl.stdin.close()
            status, fields = headers(curl.stdout)
            mime_type = fields.get(b"content-type", b"").split(b";", 1)[0]
            if (status == b"200" and mime_type == b"text/event-stream"
                    and curl.stdout.readline(2048).rstrip() == b"event: ready"
                    and curl.stdout.readline(2048).rstrip() == b"data:"
                    and curl.stdout.readline(2048) in (b"\n", b"\r\n")):
                return
        except BrokenPipeError:
            pass
        finally:
            if curl.poll() is None:
                curl.terminate()
    raise ProofError("SSE did not open with a complete ready event.")


def screen_response(host, *options):
    output = command(https(host, "/screen/invalid/websockify", "--http1.1", "--dump-header", "-",
                           "--output", "/dev/null", *options), "WebSocket screen probe failed.", timeout=7)
    lines = output.lower().splitlines()
    return (bool(lines) and lines[0].split()[1:2] == ["404"],
            "cache-control: no-store, no-transform" in lines)


def check_screen(host):
    regular = screen_response(host)
    upgrade = screen_response(host, "--header", "Connection: Upgrade", "--header", "Upgrade: websocket",
                              "--header", "Sec-WebSocket-Version: 13",
                              "--header", "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==")
    # The regular relay adds cache headers. The upgrade handler rejects the deliberately invalid capability with a bare 404.
    return regular == (True, True) and upgrade == (True, False)


def check_running(target, app_host, timeout, *, computers):
    check_container(target, "migrate", "{{.State.Status}}:{{.State.ExitCode}}", "exited:0",
                    "The migration container did not exit successfully.")
    wait_for(lambda: api_status(target) == "200", timeout, "API health did not return 200.")
    check_container(target, "api", "{{.State.Status}}:{{.State.Health.Status}}", "running:healthy",
                    "An API replica did not report healthy.")
    check_container(target, "worker", "{{.State.Status}}:{{.State.Health.Status}}", "running:healthy",
                    "The worker did not report a healthy heartbeat.")
    if computers:
        wait_for(supervisor_ready, timeout, "The supervisor did not return HTTP 200 with ready:true.")
    check_process_identity(target, "postgres", "999:0000000000000000:1")
    wait_for(lambda: probe_status(https(app_host, "/health", *STATUS), "200"), timeout,
             "HTTPS health through Caddy did not return 200.")
    check_process_identity(target, "caddy", "10001:0000000000000400:1")


def prove(target, app_host, timeout):
    target.check_fresh([80, 443, 4300, 15432])
    try:
        target.run(*UP, "--wait-timeout", str(timeout), failure="Compose startup failed. Inspect migration and service readiness on staging.")
        check_running(target, app_host, timeout, computers=True)
        print("Verified migration, API, worker and supervisor readiness, and Postgres and Caddy runtime privileges.")
        check_sse(app_host, create_device_credential(target))
        wait_for(lambda: check_screen(app_host), timeout, "The WebSocket screen route did not reject the invalid Upgrade as expected.")
        print("Verified Caddy HTTPS, the SSE ready frame and the WebSocket Upgrade route.")

        target.run("stop", "postgres", failure="Could not stop staging Postgres.")
        wait_for(lambda: api_status(target) == "503", timeout,
                 "API health did not return 503 with Postgres stopped.")
        target.run("start", "--wait", "--wait-timeout", str(timeout), "postgres", failure="Could not restart staging Postgres.")
        wait_for(lambda: api_status(target) == "200", timeout,
                 "API health did not recover to 200 after Postgres restarted.")
        print("Verified API health 503 during the Postgres outage and 200 after recovery.")
    finally:
        target.remove()
    print("Production smoke complete. The staging stack was removed.")


def main():
    parser = ProofArguments(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--project", help="a fresh, non-production staging project name")
    mode.add_argument("--live", action="store_true", help="read-only production health and migration checks")
    parser.add_argument("--computers", action="store_true", help="check the computer overlay in live mode")
    parser.add_argument("--env-file", type=Path, default=HERE / ".env")
    parser.add_argument("--timeout", type=int, default=240, help="seconds to wait per readiness check (default: 240)")
    parser.add_argument("app_host", help="DNS hostname served by Caddy")
    args = parser.parse_args()
    if not (HOSTNAME.fullmatch(args.app_host) and 1 <= args.timeout <= 300):
        raise ProofError("Use a lowercase DNS hostname and a timeout of 1–300 seconds.")
    if args.live:
        target = Compose(PRODUCTION, args.env_file, computers=args.computers)
        check_running(target, args.app_host, args.timeout, computers=args.computers)
        wait_for(lambda: probe_status(https(args.app_host, "/", *STATUS), "200"), args.timeout,
                 "The frontend did not return HTTP 200 through Caddy.")
        if args.computers:
            wait_for(lambda: check_screen(args.app_host), args.timeout, "The screen route did not pass its probe.")
        print("Production smoke passed.")
        return
    if args.computers:
        parser.error("--computers requires --live")
    with exclusive():
        prove(Target(args.project, args.env_file), args.app_host, args.timeout)


if __name__ == "__main__":
    execute(main)

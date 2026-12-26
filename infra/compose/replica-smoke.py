#!/usr/bin/env python3
"""Prove a rolling replacement and live SSE on a disposable 3-API, 2-worker stack."""

from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from hashlib import sha256
from http.client import HTTPSConnection
from ipaddress import ip_address
import json
import os
from pathlib import Path
from runpy import run_path
import secrets
import ssl
import sys
import tempfile
from uuid import uuid4

from deployment import (APP_LOGIN, DOCKER, HERE, PSQL, UP, Compose, ProofArguments, ProofError,
                        Target, command, exclusive, execute)

sys.path.insert(0, str(HERE.parent / "updater"))
from release import Manifest
import rolling

wait_for = run_path(str(HERE / "production-smoke.py"))["wait_for"]
PORT = 18443
AGENT = "http://fixture:8090"
OVERRIDE = """services:
  postgres:
    ports: !reset []
  caddy:
    ports: !override ["127.0.0.1:18443:443"]
  fixture:
    image: ${OWNBOT_IMAGE_PREFIX}-app@${OWNBOT_APP_DIGEST}
    command: [node, /fixture.mjs]
    pull_policy: never
    read_only: true
    cap_drop: [ALL]
    networks: [application]
    volumes:
      - ./replica-smoke-fixture.mjs:/fixture.mjs:ro
"""


class ReplicaTarget(Target):
    def __init__(self, project, manifest, override):
        # Keep the production-resource and project-name safeguards from Target, with the base stack only.
        super().__init__(project, Path("/dev/null"))
        env = {
            "PATH": os.environ.get("PATH", ""), "COMPOSE_DISABLE_ENV_FILE": "1",
            **manifest.pins, "OWNBOT_HOST": "localhost", "OWNBOT_EDGE_PROXY": "direct",
            "OWNBOT_API_REPLICAS": "3", "OWNBOT_WORKER_REPLICAS": "2",
            "API_METRICS_PORT": "9430", "INITIAL_ADMIN_EMAILS": "owner@example.invalid",
            "POSTGRES_PASSWORD": secrets.token_hex(32), "OWNBOT_DB_PASSWORD": secrets.token_hex(32),
            "BETTER_AUTH_SECRET": secrets.token_hex(32), "OWNBOT_SECRETS_KEY": secrets.token_hex(32),
            "GOOGLE_OAUTH_CLIENT_ID": "fixture.apps.googleusercontent.com", "GOOGLE_OAUTH_CLIENT_SECRET": "fixture",
            "ARTIFACT_STORE": "s3", "S3_ENDPOINT": AGENT, "S3_BUCKET": "fixture",
            "S3_ACCESS_KEY_ID": "fixture", "S3_SECRET_ACCESS_KEY": "fixture", "S3_PATH_STYLE": "true",
            "REMOTE_AGENT_PRIVATE_ORIGINS": AGENT, "REMOTE_AGENT_IDLE_TIMEOUT_MS": "90000",
            "THREAD_TITLES": "off",
        }
        base = Compose(project, Path("/dev/null"), computers=False, env=env)
        self.compose, self.env = (*base.compose, "-f", str(override)), base.env


def sql(target, query):
    return command(target.app_db(*PSQL, *APP_LOGIN, "--single-transaction", "--file=-"),
                   "Could not access the disposable replica database.", input=query.encode(), env=target.env)


def seed(target):
    token = "obd_" + secrets.token_urlsafe(32)
    actor, bot = uuid4(), uuid4()
    key_hash = sha256(token.encode()).hexdigest()
    sql(target, f"""
INSERT INTO public.users (id, email) VALUES ('{actor}', 'replica-smoke@example.invalid');
INSERT INTO public.user_roles (user_id, role) VALUES ('{actor}', 'member');
INSERT INTO public.bots (id, user_id, name, runtime_kind, runtime_endpoint_url)
VALUES ('{bot}', '{actor}', 'Replica smoke', 'agui_remote', '{AGENT}/agent');
INSERT INTO public.host_device_keys (user_id, name, key_hash, expires_at)
VALUES ('{actor}', 'Replica smoke', '{key_hash}', now() + interval '10 minutes');
""")
    return token, bot


def start_run(stack, context, token, bot):
    connection = HTTPSConnection("localhost", PORT, context=context, timeout=85)
    stack.callback(connection.close)
    thread, run = uuid4(), uuid4()
    body = json.dumps({
        "threadId": str(thread), "runId": str(run), "state": {}, "tools": [], "context": [], "forwardedProps": {},
        "messages": [{"id": str(uuid4()), "role": "user", "content": "Hold the run until released."}],
    })
    connection.request("POST", f"/api/agents/{bot}/runs", body, headers={
        "Host": "localhost", "Authorization": f"Bearer {token}", "Accept": "text/event-stream",
        "Content-Type": "application/json",
    })
    response = connection.getresponse()
    if response.status != 200 or not response.getheader("Content-Type", "").startswith("text/event-stream"):
        raise ProofError("The fake-provider run did not open an SSE response.")
    stack.callback(response.close)
    return response, thread, run


def fixture(target, path, method="GET"):
    return target.run("exec", "-T", "fixture", "node", "-e",
                      "fetch(process.argv[1], {method:process.argv[2]}).then(async r=>{"
                      "if(!r.ok) process.exit(1); console.log(await r.text())})",
                      f"http://127.0.0.1:8090{path}", method, failure="Fake agent barrier failed.", timeout=5)


def active_stream(target, container):
    output = rolling.docker(target, "exec", container, "node", "-e",
                            "fetch('http://127.0.0.1:9430/metrics').then(r=>r.text()).then(console.log)",
                            failure="Could not read the API replica's loopback metrics.", timeout=5)
    return "ownbot_sse_connections 1" in output.splitlines()


def draining_api(target, old):
    if len(rolling.containers(target, "api") - old) != 1:
        return False
    first = min(old)
    state = rolling.docker(target, "inspect", "--format", "{{.State.Status}}", first,
                           failure="Could not inspect the draining API.")
    if state != "running":
        return False
    result = rolling.docker(target, "exec", first, "node", "-e",
                            "fetch('http://127.0.0.1:3000/health').then(r=>console.log(r.status))"
                            ".catch(()=>console.log('closed'))",
                            failure="Could not probe the draining API.", timeout=5)
    return result in ("503", "closed")


def worker_for_run(target, workers):
    peer, = json.loads(fixture(target, "/peers"))
    peer = ip_address(peer.removeprefix("::ffff:"))
    template = '{{range .NetworkSettings.Networks}}{{println .IPAddress .GlobalIPv6Address}}{{end}}'
    for worker in workers:
        addresses = rolling.docker(target, "inspect", "--format", template, worker,
                                   failure="Could not identify the worker holding the fake run.")
        if peer in {ip_address(address) for address in addresses.split()}:
            return worker
    raise ProofError("The fake run did not come from an original worker.")


def draining_worker(target, worker):
    status = rolling.docker(target, "exec", worker, "node", "-e",
                            "console.log(require('node:fs').existsSync('/tmp/ownbot-worker-id') ? 'ready' : 'draining')",
                            failure="Could not inspect the active worker's drain.", timeout=5)
    return status == "draining"


def check_run(target, response, thread, run):
    lifecycle = []
    for line in response:
        if line.startswith(b"data: "):
            event = json.loads(line[6:])
            if event.get("type") in ("RUN_STARTED", "RUN_FINISHED", "RUN_ERROR"):
                lifecycle.append(event["type"])
    expected = ["RUN_STARTED", "RUN_FINISHED"]
    persisted = sql(target, f"""
SELECT type FROM public.events WHERE thread_id = '{thread}' AND run_id = '{run}'
AND type IN ('RUN_STARTED', 'RUN_FINISHED', 'RUN_ERROR') ORDER BY seq;
""")
    if lifecycle != expected or persisted.splitlines() != expected:
        raise ProofError("A rolling replacement interrupted a live run or changed its event sequence.")


def prove(target):
    target.check_fresh([PORT])
    try:
        target.run(*UP, "--wait-timeout", "240", failure="Replica smoke stack did not become healthy.")
        def edge_context():
            # The launcher drops to the Caddy user, but exec starts as root without capabilities.
            root = target.run("exec", "-T", "--user", "10001:10001", "caddy", "cat",
                              "/data/caddy/pki/authorities/local/root.crt",
                              failure="Could not load the disposable edge's TLS trust root.")
            return ssl.create_default_context(cadata=root)

        def edge_ready(context, method="GET"):
            try:
                with_connection = HTTPSConnection("localhost", PORT, context=context, timeout=4)
                try:
                    with_connection.request(method, "/health", headers={"Host": "localhost"})
                    return with_connection.getresponse().status == 200
                finally:
                    with_connection.close()
            except OSError:
                return False

        wait_for(lambda: edge_ready(edge_context()), 30, "The test edge did not become healthy.")
        context = edge_context()
        token, bot = seed(target)
        old_api, old_worker = (rolling.containers(target, role) for role in rolling.APP_ROLES)
        if (len(old_api), len(old_worker)) != (3, 2):
            raise ProofError("The test did not start exactly three APIs and two workers.")
        # A version change gives the replacement a different Compose config even with the same image.
        target.env["OWNBOT_VERSION"] = "replica-smoke-next"
        services = json.loads(target.run("config", "--format", "json", failure="Invalid replacement config."))["services"]
        with ExitStack() as stack:
            runs = [start_run(stack, context, token, bot) for _ in old_api]
            wait_for(lambda: fixture(target, "/pending") == "3", 15, "The fake provider did not receive three runs.")
            if not all(active_stream(target, container) for container in old_api):
                raise ProofError("Caddy did not spread three live streams across all API replicas.")
            with ThreadPoolExecutor(max_workers=1) as executor:
                update = executor.submit(rolling.replace_replicas, target, "api", services["api"], 3)
                try:
                    wait_for(lambda: draining_api(target, old_api), 45, "The first API never entered its drain.")
                    for method in ("GET", "HEAD"):
                        if not edge_ready(context, method):
                            raise ProofError(f"The edge did not serve {method} /health during the API drain.")
                finally:
                    fixture(target, "/release", "POST")
                for run in runs:
                    check_run(target, *run)
                update.result()
        with ExitStack() as stack:
            run = start_run(stack, context, token, bot)
            wait_for(lambda: fixture(target, "/pending") == "1", 15, "The fake agent did not receive the worker-drain run.")
            worker = worker_for_run(target, old_worker)
            with ThreadPoolExecutor(max_workers=1) as executor:
                update = executor.submit(rolling.replace_replicas, target, "worker", services["worker"], 2)
                try:
                    wait_for(lambda: draining_worker(target, worker), 55, "The active worker never entered its drain.")
                finally:
                    fixture(target, "/release", "POST")
                check_run(target, *run)
                update.result()
        for role, old in (("api", old_api), ("worker", old_worker)):
            current = rolling.containers(target, role)
            if old & current or len(old) != len(current):
                raise ProofError(f"The rolling update did not replace the full {role} set.")
        print("Verified three-way API load balancing, ordered SSE completion during API and worker drains, and replacement of every replica.")
    finally:
        target.remove()


def main():
    parser = ProofArguments(description=__doc__)
    parser.add_argument("--project", required=True, help="a fresh project on a disposable Docker host")
    parser.add_argument("--manifest", required=True, type=Path, help="the pinned release manifest for locally cached images")
    args = parser.parse_args()
    if os.environ.get("SANDBOX_TEST_RUNTIME") not in {"runc", "runsc"}:
        raise ProofError("Set SANDBOX_TEST_RUNTIME=runc or runsc to opt in to the Docker replica smoke.")
    manifest = Manifest.parse(args.manifest.read_text())
    with exclusive(), tempfile.TemporaryDirectory() as scratch:
        override = Path(scratch) / "replica-smoke.yml"
        override.write_text(OVERRIDE)
        prove(ReplicaTarget(args.project, manifest, override))


if __name__ == "__main__":
    execute(main)

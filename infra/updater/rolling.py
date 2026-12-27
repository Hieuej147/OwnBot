"""Replace Compose application containers with at most one additional replica at a time."""

import math
from pathlib import Path
import re
import time

from deployment import DOCKER, UP, ProofError, command


APP_ROLES = ("api", "worker")
MIB = 1024**2
RAM_RESERVE = 256 * MIB


def supports_rolling(services):
    api = services.get("api", {}).get("environment", {})
    worker = services.get("worker", {}).get("environment", {})
    return (api.get("OWNBOT_API_BIND") == "0.0.0.0" and bool(worker.get("OWNBOT_WORKER_READY_FILE"))
            and (api.get("ARTIFACT_STORE") == "s3" or replica_count(services, "worker") > 1))


def replica_count(services, role):
    return int(services[role].get("scale", services[role].get("deploy", {}).get("replicas", 1)))


def containers(target, role):
    ids = target.run("ps", "--all", "--quiet", role, failure=f"Could not list {role} replicas.").splitlines()
    return set(ids)


def docker(target, *args, failure, timeout=360):
    return command((*DOCKER, *args), failure, env=target.env, timeout=timeout)


def wait_healthy(target, ids, *, timeout=240):
    deadline = time.monotonic() + timeout
    template = "{{.State.Status}}:{{if .State.Health}}{{.State.Health.Status}}{{end}}"
    while True:
        status = docker(target, "inspect", "--format", template, *sorted(ids),
                        failure="Could not inspect replica health.").splitlines()
        if status == ["running:healthy"] * len(ids):
            return
        if any(state not in ("running:healthy", "running:starting") for state in status) or time.monotonic() >= deadline:
            raise ProofError("A replica did not become healthy. The old replica was retained.")
        time.sleep(1)


def memory_bytes(value):
    match = re.fullmatch(r"(\d+(?:\.\d+)?)\s*([KMGTP]?i?B)", str(value))
    if not match:
        raise ProofError("Could not read the replica memory budget.")
    number, unit = match.groups()
    power = "BKMGTP".index(unit[0])
    return math.ceil(float(number) * (1024 if "i" in unit else 1000)**power)


def require_ram(target, old, service):
    configured = service.get("mem_limit")
    limit = memory_bytes(configured) if configured else 0
    if not limit:
        # With no container cap, budget at least the current working set.
        usage = docker(target, "stats", "--no-stream", "--format", "{{.MemUsage}}", old,
                       failure="Could not measure the old replica's memory usage.")
        limit = memory_bytes(usage.split("/", 1)[0].strip())
    status = Path("/proc/meminfo").read_text()
    available = re.search(r"^MemAvailable:\s+(\d+) kB$", status, re.M)
    if not available or int(available[1]) * 1024 < RAM_RESERVE + limit:
        raise ProofError("Insufficient free RAM for a rolling replica replacement.")


def require_connections(target, old, new):
    # DML, LISTEN, four Graphile connections per worker, and one probe per worker.
    def slots(services, role):
        pool = int(services[role].get("environment", {}).get("DB_POOL_MAX") or 10)
        return pool + (6 if role == "worker" else 1)

    steady = sum(replica_count(new, role) * max(slots(old, role), slots(new, role)) for role in APP_ROLES)
    surge = max(slots(new, role) for role in APP_ROLES)
    available = target.run(
        "exec", "-T", "postgres", "psql", "-XAt", "-U", "postgres", "-d", "ownbot", "-c",
        "select current_setting('max_connections')::int - current_setting('superuser_reserved_connections')::int"
        " - current_setting('reserved_connections')::int"
        " - (select count(*) from pg_stat_activity where backend_type = 'client backend' and usename <> 'ownbot')",
        failure="Could not read the Postgres connection budget.",
    )
    # Leave room for migration and the optional model gateway's four connections.
    if steady + surge + 5 > int(available):
        raise ProofError("Postgres max_connections has insufficient headroom for a rolling replica replacement.")


def wait_published(target, container):
    address = docker(target, "inspect", "--format",
                     '{{(index .NetworkSettings.Networks "' + target.project + '_application").IPAddress}}',
                     container, failure="Could not read the replacement API's bridge address.")
    if not address:
        raise ProofError("The replacement API is missing its bridge address.")
    lookup = (
        "const r=new (require('node:dns').promises.Resolver)({timeout:500,tries:1});"
        "r.setServers(['127.0.0.1:5353']);"
        "r.resolve4('api.').then(a=>console.log(a.join(' '))).catch(()=>{})"
    )
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        advertised = target.run("exec", "-T", "api-discovery", "node", "-e", lookup, timeout=5,
                                failure="Could not check the edge's API discovery records.")
        if address in advertised.split():
            return
        time.sleep(1)
    raise ProofError("The replacement API was healthy but missing from discovery. The old API was retained.")


def replace_replicas(target, role, service, replicas):
    old = containers(target, role)
    if len(old) != replicas:
        raise ProofError(f"The running {role} count differs from Compose. Reconcile the deployment before updating.")
    wait_healthy(target, old)
    duration_ms = int(service.get("environment", {}).get("RUN_MAX_DURATION_MS") or 14_400_000)
    for retiring in sorted(old):
        require_ram(target, retiring, service)
        before = containers(target, role)
        target.run("up", "-d", "--no-build", "--pull", "never", "--no-deps", "--no-recreate",
                   "--scale", f"{role}={replicas + 1}", role, failure=f"Could not start the replacement {role}.")
        replacement = containers(target, role) - before
        if len(replacement) != 1:
            raise ProofError(f"Expected exactly one new {role} replica.")
        wait_healthy(target, replacement)
        if role == "worker":
            # The worker stops claiming; the graphile host and interactive runs drain under their fences.
            stop = ("--signal", "SIGUSR2", "--timeout", "-1")
            timeout = math.ceil(duration_ms / 1000) + 300
        else:
            wait_published(target, next(iter(replacement)))
            stop = ("--timeout", "90")
            timeout = 100
        docker(target, "stop", *stop, retiring, timeout=timeout, failure=f"Could not drain the old {role}.")
        docker(target, "rm", retiring, failure=f"Could not remove the drained {role}.")


def preflight(target, services):
    require_connections(target, services, services)
    for role in APP_ROLES:
        ids = containers(target, role)
        if len(ids) != replica_count(services, role):
            raise ProofError(f"The running {role} count differs from Compose. Reconcile the deployment before updating.")
        wait_healthy(target, ids)
        for container in sorted(ids):
            require_ram(target, container, services[role])


def validate_switch(target, old, new):
    old_store = old["api"]["environment"].get("ARTIFACT_STORE") or "local"
    new_store = new["api"]["environment"].get("ARTIFACT_STORE") or "local"
    if (not supports_rolling(new) or old_store != new_store
            or any(replica_count(old, role) != replica_count(new, role) for role in APP_ROLES)):
        raise ProofError("Rolling updates require compatible releases, the same artifact store and unchanged replica counts.")
    if old["postgres"] != new["postgres"]:
        raise ProofError("Apply Postgres configuration or image changes in a separate maintenance window.")
    require_connections(target, old, new)


def switch(target, new):
    # Migrations precede the first replacement. Both app releases must support the migrated schema.
    target.run("up", "--no-deps", "--no-start", "--force-recreate", "migrate",
               failure="Could not prepare the release migration.")
    target.run("start", "migrate", failure="Could not start the release migration.")
    migrations = containers(target, "migrate")
    if len(migrations) != 1:
        raise ProofError("Expected one release migration container.")
    migration = migrations.pop()
    if docker(target, "wait", migration, failure="Could not wait for the release migration.") != "0":
        raise ProofError("The release migration failed.")
    if new["api"]["environment"].get("ARTIFACT_STORE") == "s3":
        replace_replicas(target, "api", new["api"], replica_count(new, "api"))
    else:
        # A local artifact store permits only one API. Its SSE tails can reconnect after the swap.
        target.run(*UP, "--no-deps", "--wait-timeout", "240", "api",
                   failure="Could not replace the local-artifact API.")
    replace_replicas(target, "worker", new["worker"], replica_count(new, "worker"))


def update_edge(target):
    target.run(*UP, "--wait-timeout", "240", "--no-deps", "api-discovery", "caddy",
               failure="Could not update the edge and API discovery services.")

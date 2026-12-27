#!/usr/bin/env python3
# Adapted backup freshness and container checks from rakazo/infra/compose/check-host.sh
# and rakazo/infra/compose/check-services.py for OwnBot snapshots and Compose services.
"""Check the running production stack and the most recent completed backup."""

import fcntl
import os
from pathlib import Path
import re
import stat
import sys
import time

from deployment import DOCKER, HERE, HOSTNAME, PRODUCTION, ProofError, command, https


SNAPSHOT = re.compile(r"ownbot-[0-9]{8}T[0-9]{6}Z-[A-Za-z0-9]{8}")
CONTAINERS = ('{{.Label "com.docker.compose.service"}}|{{.Label "com.docker.compose.oneoff"}}'
              '|{{.ID}}|{{.State}}|{{.Status}}')
LOCK = HERE / ".env.backup.lock"


def regular_mtime(path):
    try:
        info = path.lstat()
    except FileNotFoundError:
        return None
    return info.st_mtime if stat.S_ISREG(info.st_mode) else None


def backup_failure(env, now):
    path = Path(env.get("OWNBOT_BACKUP_DIR", ""))
    hours = env.get("OWNBOT_BACKUP_MAX_AGE_HOURS") or "36"
    mount = env.get("OWNBOT_BACKUP_MOUNT")
    if not path.is_absolute() or not re.fullmatch(r"[1-9][0-9]{0,3}", hours):
        return "Set an absolute OWNBOT_BACKUP_DIR and a backup age of 1–9999 hours."
    if mount:
        mount_path = Path(mount)
        mount_failure = "Backup destination is outside the configured mounted disk or the disk is unavailable."
        if not mount_path.is_absolute() or not path.resolve().is_relative_to(mount_path.resolve()):
            return mount_failure
        command(("mountpoint", "-q", "--", mount), mount_failure, timeout=5)
    if path.is_dir():
        for snapshot in path.iterdir():
            if not SNAPSHOT.fullmatch(snapshot.name) or snapshot.is_symlink() or not snapshot.is_dir():
                continue
            completed = regular_mtime(snapshot / ".complete")
            if completed is None or not 0 <= now - completed <= int(hours) * 3600:
                continue
            if regular_mtime(snapshot / "SHA256SUMS") is not None and any(
                regular_mtime(snapshot / filename) is not None for filename in ("postgres.dump", "snapshot.tar.age")
            ):
                return None
    return f"No successful OwnBot backup completed within {hours} hours."


def service_failures():
    # The backup holds this lock while it temporarily stops the application containers.
    with LOCK.open("a", encoding="utf-8") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_SH | fcntl.LOCK_NB)
        except BlockingIOError:
            return []
        rows = command((*DOCKER, "container", "ls", "--all", "--filter",
                        f"label=com.docker.compose.project={PRODUCTION}", "--format", CONTAINERS),
                       "Could not inspect OwnBot production containers.", timeout=10)
        services = {}
        for line in rows.splitlines():
            service, one_off, container, state, status = line.split("|", 4)
            if one_off.lower() != "true":
                services.setdefault(service, []).append((container, state, status))
        failures = [
            f"{service} has missing or unhealthy replicas."
            for service in ("postgres", "api", "worker", "supervisor")
            if (service != "supervisor" or service in services) and (
                not services.get(service) or not all(
                    state == "running" and "(healthy)" in status
                    for _, state, status in services[service]
                )
            )
        ]
        caddy = next((container for container, state, _ in services.get("caddy", []) if state == "running"), "")
        if not re.fullmatch(r"[a-f0-9]{12,64}", caddy):
            return [*failures, "Caddy has no running container."]
        failure = "HTTPS health through Caddy failed."
        try:
            config = command((*DOCKER, "container", "inspect", "--format", "{{range .Config.Env}}{{println .}}{{end}}", caddy),
                             failure, timeout=10)
            host = next((line.removeprefix("OWNBOT_HOST=").lower() for line in config.splitlines()
                         if line.startswith("OWNBOT_HOST=")), "")
            if not HOSTNAME.fullmatch(host) or command(
                https(host, "/health", "--output", "/dev/null", "--write-out", "%{http_code}"),
                failure, timeout=7,
            ) != "200":
                failures.append(failure)
        except ProofError:
            failures.append(failure)
        return failures


def main():
    failures = []
    try:
        failure = backup_failure(os.environ, time.time())
        if failure:
            failures.append(failure)
    except ProofError as error:
        failures.append(str(error))
    except (OSError, RuntimeError):
        failures.append("Could not inspect OwnBot backup history.")
    try:
        failures.extend(service_failures())
    except ProofError as error:
        failures.append(str(error))
    except (OSError, ValueError):
        failures.append("Could not inspect OwnBot production containers.")
    for failure in failures:
        print(f"OwnBot health check failed: {failure}", file=sys.stderr)
    return bool(failures)


if __name__ == "__main__":
    sys.exit(main())

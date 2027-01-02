#!/usr/bin/env python3
# Adapted the verified-release and cached rollback workflow from
# rakazo/infra/updater/src/index.ts for OwnBot's digest manifests and host Compose.
"""Bootstrap and update the digest-pinned OwnBot production stack."""

from contextlib import contextmanager
import fcntl
import json
import math
from pathlib import Path
import os
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import time
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "infra/compose"))

from deployment import DOCKER, HERE, HOSTNAME, PRODUCTION, UP, Compose, ProofArguments, ProofError, command, execute
import release
import rolling


ENV = HERE / ".env"
DOCKER_SOCKET = Path("/var/run/docker.sock")
MANIFEST = ROOT / release.ASSET
UPDATE_LOCK = HERE / ".env.update.lock"
BACKUP_LOCK = HERE / ".env.backup.lock"
RECOVERY = ROOT / "data/.ownbot-update"
TOOL_ENV = {key: os.environ[key] for key in ("PATH", "HOME") if key in os.environ}
BACKUP_ENV = {key: value for key, value in os.environ.items() if key.startswith("OWNBOT_BACKUP_")}
APP_SERVICES = ("caddy", "api", "worker")
EMAIL = re.compile(r"[A-Za-z0-9._%+\-]+@[A-Za-z0-9.-]+\.[A-Za-z0-9-]+")
ASSIGNMENT = re.compile(r"[ \t]*(?:export[ \t]+)?([A-Z][A-Z0-9_]*)[ \t]*=(.*)")
GOOGLE_KEYS = ("GOOGLE_OAUTH_CLIENT_ID", "GOOGLE_OAUTH_CLIENT_SECRET")
PULL_ATTEMPTS = 4
PULL_RETRY_SECONDS = (15, 30, 60)
DRAIN_SCRIPT = "apps/server/src/scripts/host-drain.ts"
DRAIN_WAIT_SECONDS = 30 * 60
# Registry blob URLs carry signed query strings; keep only the scheme, host, and path.
SIGNED_URL = re.compile(r"""(https?://)(?:[^\s/@"']*@)?([^\s?#"']*)(?:[?#][^\s"']*)?""")
TERMINAL_CONTROL = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]")


@contextmanager
def exclusive(path):
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW, 0o600), "wb") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ProofError("Another OwnBot update or backup holds the deployment lock.") from None
        yield


def atomic_write(path, content):
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as temp:
        temp_path = Path(temp.name)
        try:
            temp.write(content)
            temp.flush()
            os.fsync(temp.fileno())
            temp_path.replace(path)
        finally:
            temp_path.unlink(missing_ok=True)


def git(*args):
    return command(("git", "-C", str(ROOT), *args), "Could not verify or change the release checkout.",
                   env={**TOOL_ENV, "GIT_TERMINAL_PROMPT": "0"})


def verify_checkout(manifest):
    git("fetch", "--quiet", "--no-tags", "--depth=1", f"{release.ORIGIN}.git", f"refs/tags/{manifest.version}")
    if git("rev-parse", "FETCH_HEAD^{commit}") != manifest.commit:
        raise ProofError("The release manifest does not match the fetched tag's commit.")
    # Recovery and smoke must still be available after switching versions.
    for path in ("infra/updater/update.py", "infra/compose/production-smoke.py"):
        git("cat-file", "-e", f"{manifest.commit}:{path}")


def docker(*args, failure, timeout=360):
    return command((*DOCKER, *args), failure, timeout=timeout, env=TOOL_ENV)


def has_computers():
    return bool(docker("container", "ls", "--all", "--quiet", "--filter",
                       f"label=com.docker.compose.project={PRODUCTION}", "--filter",
                       "label=com.docker.compose.service=supervisor", failure="Could not inspect the production project."))


def stack(computers):
    return Compose(PRODUCTION, ENV, computers=computers, env=TOOL_ENV)


def rendered(target, manifest, computers, *, settings=None):
    config = json.loads(target.run("config", "--format", "json", failure="Invalid production Compose configuration."))
    services = config["services"]
    expected = {"api": "app", "worker": "app", "migrate": "app", "caddy": "edge"}
    if "api-discovery" in services:
        expected["api-discovery"] = "app"
    if computers:
        expected["supervisor"] = "supervisor"
        supervisor = services["supervisor"]["environment"]
        if (supervisor["SUPERVISOR_IMAGE"] != manifest.image("agent-computer")
                or supervisor["SUPERVISOR_PROXY_IMAGE"] != manifest.image("egress-proxy")):
            raise ProofError("Compose computer and proxy image pins differ from the deployment manifest.")
    if any(services[name]["image"] != manifest.image(image) for name, image in expected.items()):
        raise ProofError("Compose image pins differ from the deployment manifest.")
    if not release.DIGEST.fullmatch(services["postgres"]["image"].rpartition("@")[2]):
        raise ProofError("Compose Postgres image is missing its digest pin.")
    host = services["caddy"]["environment"]["OWNBOT_HOST"]
    if not HOSTNAME.fullmatch(host):
        raise ProofError("Set a lowercase DNS hostname in OWNBOT_HOST.")
    if ("api-discovery" in services and rolling.replica_count(services, "api") > 1
            and services["api"]["environment"].get("ARTIFACT_STORE") != "s3"):
        raise ProofError("OWNBOT_API_REPLICAS above one requires ARTIFACT_STORE=s3.")
    if settings is not None:
        settings.update(services)
    return host


def replace_pins(contents, manifest):
    remaining = dict(manifest.pins)
    lines = []
    for line in contents.splitlines(keepends=True):
        setting = ASSIGNMENT.fullmatch(line.rstrip("\r\n"))
        if setting and (key := setting[1]) in manifest.pins:
            if key not in remaining:
                raise ProofError("Compose environment contains repeated image pins.")
            value = setting[2]
            if value and not (release.DIGEST.fullmatch(value) or value == release.PREFIX):
                raise ProofError("Use unquoted image pins in the Compose environment.")
            line = f"{key}={remaining.pop(key)}\n"
        lines.append(line)
    result = "".join(lines)
    if result and not result.endswith("\n"):
        result += "\n"
    return result + "".join(f"{key}={value}\n" for key, value in remaining.items())


def pull_failure(stderr):
    """Docker's last error line, without URL credentials, query strings, or terminal controls."""
    lines = [line for line in (stderr or b"").decode(errors="replace").splitlines() if line.strip()]
    if not lines:
        return ""
    detail = SIGNED_URL.sub(lambda match: f"{match[1]}{match[2]}", TERMINAL_CONTROL.sub("", lines[-1]))
    return "".join(character for character in detail if character.isprintable()).strip()[:300]


def pull_images(manifest, computers):
    # Docker keeps finished layers, so a retry resumes an interrupted download.
    for service in (release.SERVICES if computers else ("app", "edge")):
        for attempt in range(1, PULL_ATTEMPTS + 1):
            try:
                subprocess.run((*DOCKER, "pull", "--quiet", manifest.image(service)), stdin=subprocess.DEVNULL,
                               stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, env=TOOL_ENV, check=True, timeout=900)
                break
            except subprocess.CalledProcessError as error:
                detail = pull_failure(error.stderr)
            except subprocess.TimeoutExpired:
                detail = "the download timed out"
            except (OSError, ValueError):
                raise ProofError(f"Could not pull the pinned {service} image.") from None
            if attempt == PULL_ATTEMPTS:
                reason = f" Docker reported: {detail}" if detail else ""
                raise ProofError(f"Could not pull the pinned {service} image after {PULL_ATTEMPTS} attempts.{reason}")
            print(f"Pulling the pinned {service} image failed (attempt {attempt} of {PULL_ATTEMPTS}). Retrying.",
                  file=sys.stderr)
            time.sleep(PULL_RETRY_SECONDS[attempt - 1])


def require_cached_release(target, manifest, computers):
    services = release.SERVICES if computers else ("app", "edge")
    postgres = target.run("config", "--images", "postgres", failure="Could not resolve the current Postgres pin.")
    docker("image", "inspect", postgres, *(manifest.image(service) for service in services),
           failure="A current release image is missing locally. Keep the full cached set for rollback.")


def start(manifest, computers):
    target = stack(computers)
    host = rendered(target, manifest, computers)
    # The migrate service is a required dependency of the API and worker.
    target.run(*UP, "--wait-timeout", "240", "--remove-orphans", failure="Compose migration or startup failed.")
    smoke(host, computers)


def smoke(host, computers):
    options = ("--computers",) if computers else ()
    command((sys.executable, "-B", str(HERE / "production-smoke.py"), "--live", *options, "--timeout", "60", host),
            "Live production smoke check failed. Inspect Compose service health and HTTPS.", env=TOOL_ENV, timeout=300)


def checkpoint(current, computers, drain_owner):
    RECOVERY.parent.mkdir(mode=0o700, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=RECOVERY.parent) as stage:
        directory = Path(stage) / "rollback"
        directory.mkdir(mode=0o700)
        atomic_write(directory / ".env", ENV.read_text())
        atomic_write(directory / release.ASSET, current.text)
        atomic_write(directory / "computers", "yes" if computers else "no")
        if drain_owner:
            atomic_write(directory / "drain-owner", drain_owner)
        directory.rename(RECOVERY)


def rollback(*, clear_drain=True, restart=True):
    if not RECOVERY.is_dir():
        raise ProofError("No interrupted update is available to roll back.")
    previous = release.Manifest.parse((RECOVERY / release.ASSET).read_text())
    computers = (RECOVERY / "computers").read_text() == "yes"
    owner_file = RECOVERY / "drain-owner"
    owner = owner_file.read_text() if clear_drain and owner_file.is_file() else None
    try:
        git("switch", "--quiet", "--detach", "--no-overwrite-ignore", previous.commit)
        atomic_write(ENV, (RECOVERY / ".env").read_text())
        atomic_write(MANIFEST, previous.text)
        if restart:
            start(previous, computers)
    finally:
        if owner:
            end_update_drain(stack(computers), owner)
    shutil.rmtree(RECOVERY)
    print(f"Restored the cached {previous.version} stack. Applied database migrations remain in place.")


def drain_command(target, mode, *args, timeout=60):
    try:
        return subprocess.run((*target.compose, *mode, "worker", "node", DRAIN_SCRIPT, *args),
                              stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                              env=target.env, timeout=timeout, check=False).returncode
    except (OSError, subprocess.TimeoutExpired):
        return 6


def wait_for_runs(target, owner, *, now, scheduled):
    wait = 0 if now else DRAIN_WAIT_SECONDS
    owned = False
    while True:
        result = drain_command(target, ("exec", "-T"), "begin", "--owner", owner, "--reason", "update",
                               "--wait", str(wait), timeout=wait + 60)
        if result in (1, 4, 126, 127):
            print("The running release or worker cannot wait for running work. Continuing with the update.")
            return True, owned or result == 4
        if result == 0 or (result == 3 and now):
            return True, True
        if result != 3:
            raise ProofError("Could not begin or renew the OwnBot update drain.")
        owned = True
        if scheduled:
            print("Runs are still active. The update will be checked again at the next timer.")
            return False, True
        if not sys.stdin.isatty():
            print("Runs are still active. Cancelling the update because there is no interactive terminal. Use apply --now to proceed immediately.")
            return False, True
        while True:
            try:
                answer = input("Runs are still active. [w]ait 30 more minutes, update [n]ow, or [c]ancel? ").strip().lower()
            except EOFError:
                answer = "c"
            if answer in ("w", "wait"):
                break
            if answer in ("n", "now"):
                return True, True
            if answer in ("", "c", "cancel"):
                print("OwnBot update cancelled.")
                return False, True


def end_update_drain(target, owner):
    args = ("end", "--owner", owner)
    if drain_command(target, ("exec", "-T"), *args) == 0:
        return
    if drain_command(target, ("run", "--rm", "--no-deps", "--pull", "never", "-T"), *args) != 0:
        print("Could not clear the OwnBot update drain. It will expire automatically.", file=sys.stderr)


def apply(current, candidate, *, now=False, scheduled=False):
    if git("rev-parse", "HEAD") != current.commit or git("status", "--porcelain", "--untracked-files=no"):
        raise ProofError("Use a clean checkout matching the current release manifest.")
    computers = has_computers()
    target = stack(computers)
    services = {}
    rendered(target, current, computers, settings=services)
    require_cached_release(target, current, computers)
    pins = replace_pins(ENV.read_text(), candidate)
    verify_checkout(candidate)
    # Download first: a failed pull must not quiesce the running release for a backup.
    pull_images(candidate, computers)
    rolling_update = rolling.supports_rolling(services)
    if rolling_update:
        rolling.preflight(target, services)

    owner = str(uuid4())
    cleanup_drain = True
    try:
        proceed, cleanup_drain = wait_for_runs(target, owner, now=now, scheduled=scheduled)
        if not proceed:
            return
        # Both paths back up with the services stopped: backup.sh refuses to copy a running deployment.
        pre_update_backup("--quiesce")
        if rolling_update:
            # Replicas drain one at a time during the switch, so the host drain ends after the backup.
            if cleanup_drain:
                end_update_drain(target, owner)
                cleanup_drain = False
            switch_release(current, candidate, computers, pins, None, rolling_from=services)
        else:
            switch_release(current, candidate, computers, pins, owner if cleanup_drain else None)
    finally:
        if cleanup_drain:
            # Resolve Compose from the current checkout after startup or rollback.
            end_update_drain(stack(computers), owner)
    print(f"OwnBot updated to {candidate.version}.")


def pre_update_backup(*options):
    command(("bash", str(ROOT / "apps/server/production/backup.sh"), *options),
            "Pre-update backup failed. Inspect the deployment backup destination and settings.",
            env={**TOOL_ENV, **BACKUP_ENV, "DOCKER_HOST": DOCKER[2], "OWNBOT_PRE_UPDATE_BACKUP": "1"}, timeout=3600)


def update_computer_services(target, services):
    gateway = docker("container", "ls", "--quiet", "--filter", f"label=com.docker.compose.project={PRODUCTION}",
                     "--filter", "label=com.docker.compose.service=model-gateway",
                     failure="Could not inspect the model gateway.")
    singletons = ("supervisor", "model-gateway") if gateway else ("supervisor",)
    owner = str(uuid4())
    duration_ms = int(services["worker"]["environment"].get("RUN_MAX_DURATION_MS") or 14_400_000)
    wait = min(999_999, math.ceil(duration_ms / 1000) + 120)
    try:
        result = drain_command(target, ("exec", "-T"), "begin", "--owner", owner, "--reason", "update",
                               "--wait", str(wait), timeout=wait + 60)
        if result != 0:
            raise ProofError("Could not drain active runs before restarting the computer services.")
        target.run(*UP, "--no-deps", "--wait-timeout", "240", *singletons,
                   failure="Could not update the computer services.")
    finally:
        end_update_drain(target, owner)


def switch_release(current, candidate, computers, pins, drain_owner, *, rolling_from=None):
    with exclusive(BACKUP_LOCK):
        checkpoint(current, computers, drain_owner)
        restart = False
        try:
            git("switch", "--quiet", "--detach", "--no-overwrite-ignore", candidate.commit)
            atomic_write(ENV, pins)
            target = stack(computers)
            services = {}
            host = rendered(target, candidate, computers, settings=services)
            if rolling_from:
                rolling.validate_switch(target, rolling_from, services)
                restart = True
                rolling.switch(target, services)
                if computers:
                    update_computer_services(target, services)
                rolling.update_edge(target)
                smoke(host, computers)
            else:
                target.run("pull", "--policy", "missing", "postgres", failure="Could not pull pinned Postgres.", timeout=900)
                restart = True
                stop = (*APP_SERVICES, "supervisor") if computers else APP_SERVICES
                target.run("stop", *stop, failure="Could not stop the old application services.")
                start(candidate, computers)
            atomic_write(MANIFEST, candidate.text)
        except (ProofError, OSError, ValueError, KeyError, TypeError, KeyboardInterrupt) as error:
            if isinstance(error, ProofError):
                print(str(error), file=sys.stderr)
            try:
                rollback(clear_drain=False, restart=restart)
            except (ProofError, OSError, ValueError, KeyError, TypeError, KeyboardInterrupt):
                raise ProofError("Update and rollback failed. The recovery checkpoint and pre-update backup are available.") from None
            raise ProofError("Update failed. The previous release manifest and stack were restored.") from None
        shutil.rmtree(RECOVERY)


def update(action, version, *, now=False):
    current = release.Manifest.parse(MANIFEST.read_text())
    target_version = version or release.latest()
    if release.stable_version(target_version) <= release.stable_version(current.version):
        print(f"OwnBot {current.version} is already at or ahead of {target_version}.")
        return
    candidate = release.fetch(target_version)
    release.verify_images(candidate)
    if action == "apply" or (action == "scheduled" and os.getenv("OWNBOT_UPDATE_AUTO_APPLY") == "1"):
        apply(current, candidate, now=now, scheduled=action == "scheduled")
    elif action == "scheduled":
        command(("bash", str(ROOT / "infra/systemd/notify.sh"), "ownbot-update.service", candidate.version),
                "Could not deliver the OwnBot update notification.")
        print(f"OwnBot {candidate.version} is available.")
    else:
        print(f"OwnBot {candidate.version} is available.")


def bootstrap(domain, email, version):
    if not HOSTNAME.fullmatch(domain) or not EMAIL.fullmatch(email):
        raise ProofError("Set a lowercase DNS hostname and one owner email.")
    if ENV.exists():
        raise ProofError("Compose environment already exists. Use the bootstrap start command.")
    manifest = release.Manifest.parse(MANIFEST.read_text(), version)
    if git("rev-parse", "HEAD") != manifest.commit:
        raise ProofError("The bootstrap checkout does not match the release manifest.")
    release.verify_images(manifest)
    values = {
        "OWNBOT_HOST": domain, "INITIAL_ADMIN_EMAILS": email,
        "OWNBOT_DOCKER_GID": str(DOCKER_SOCKET.stat().st_gid),
        **{key: secrets.token_hex(32) for key in (
            "POSTGRES_PASSWORD", "OWNBOT_DB_PASSWORD", "BETTER_AUTH_SECRET", "OWNBOT_SECRETS_KEY",
            "SANDBOX_SUPERVISOR_TOKEN", "SUPERVISOR_MASTER_KEY", "SANDBOX_SCREEN_KEY",
        )},
    }
    signin = sys.stdin.read(4097)
    if signin:
        pairs = [line.partition("=") for line in signin.splitlines()]
        if (len(pairs) != len(GOOGLE_KEYS) or {key for key, _, _ in pairs} != set(GOOGLE_KEYS)
                or any(not re.fullmatch(r"[a-zA-Z0-9._-]{1,1024}", value) for _, _, value in pairs)):
            raise ProofError("The optional bootstrap sign-in file must contain the two Google OAuth settings.")
        values.update({key: value for key, _, value in pairs})
    pull_images(manifest, computers=True)
    atomic_write(ENV, "".join(f"{key}={value}\n" for key, value in (manifest.pins | values).items()))
    stack(True).run("pull", "--policy", "missing", "postgres", failure="Could not pull pinned Postgres.", timeout=900)


def main():
    os.umask(0o077)
    parser = ProofArguments(description=__doc__)
    actions = parser.add_subparsers(dest="action", required=True)
    for action in ("check", "apply"):
        subparser = actions.add_parser(action)
        subparser.add_argument("version", nargs="?", help="stable version (default: latest)")
        if action == "apply":
            subparser.add_argument("--now", action="store_true", help="set the drain and apply without waiting for active runs")
    for action in ("scheduled", "rollback", "start"):
        actions.add_parser(action)
    setup = actions.add_parser("bootstrap")
    setup.add_argument("domain")
    setup.add_argument("email")
    setup.add_argument("version")
    args = parser.parse_args()
    with exclusive(UPDATE_LOCK):
        if args.action == "rollback":
            with exclusive(BACKUP_LOCK):
                rollback()
        elif RECOVERY.exists():
            raise ProofError("An interrupted update needs rollback before another deployment operation.")
        elif args.action == "bootstrap":
            bootstrap(args.domain, args.email, args.version)
        elif args.action == "start":
            manifest = release.Manifest.parse(MANIFEST.read_text())
            if git("rev-parse", "HEAD") != manifest.commit:
                raise ProofError("The checkout does not match the initial deployment manifest.")
            target = stack(True)
            rendered(target, manifest, True)
            target.run("pull", "--policy", "missing", "postgres", failure="Could not pull pinned Postgres.", timeout=900)
            start(manifest, computers=True)
        else:
            update(args.action, getattr(args, "version", None), now=getattr(args, "now", False))


if __name__ == "__main__":
    execute(main)

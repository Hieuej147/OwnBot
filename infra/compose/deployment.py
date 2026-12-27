"""Shared staging safeguards for the deployment and recovery proofs."""

import argparse
from contextlib import contextmanager
import fcntl
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import tempfile


HERE = Path(__file__).resolve().parent
PRODUCTION = "ownbot-production"
DOCKER = ("docker", "--host", "unix:///var/run/docker.sock")
DOCKER_ENV = {key: value for key, value in os.environ.items() if key != "DOCKER_CONTEXT"}
CURL = ("curl", "-q", "--silent", "--noproxy", "*", "--connect-timeout", "3", "--max-time", "5")
HOSTNAME = re.compile(r"(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+"
                      r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")
UP = ("up", "-d", "--no-build", "--pull", "never", "--wait")
PSQL = ("psql", "-X", "--quiet", "--tuples-only", "--no-align", "--set=ON_ERROR_STOP=1")
APP_LOGIN = ("--host=127.0.0.1", "--username=ownbot", "--dbname=ownbot")
RESOURCES = (("container", ("--all",)), ("volume", ()), ("network", ()))


class ProofError(Exception):
    pass


def https(host, path, *options):
    # Use local Caddy while retaining the configured hostname for SNI and certificate validation.
    return (*CURL, "--resolve", f"{host}:443:127.0.0.1", *options, f"https://{host}{path}")


class ProofArguments(argparse.ArgumentParser):
    def error(self, _message):
        # argparse otherwise echoes invalid arguments, including accidentally pasted credentials.
        self.print_usage(sys.stderr)
        self.exit(2, "Invalid deployment proof arguments. See --help.\n")


def command(args, failure, *, input=None, timeout=360, env=DOCKER_ENV):
    try:
        result = subprocess.run(args, input=input, stdin=subprocess.DEVNULL if input is None else None,
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                env=env, check=True, timeout=timeout)
        return result.stdout.decode().strip()
    except (OSError, ValueError, subprocess.SubprocessError):
        raise ProofError(failure) from None


def arguments(description):
    parser = ProofArguments(description=description)
    parser.add_argument("--project", required=True, help="a fresh, non-production Compose project name")
    parser.add_argument("--env-file", type=Path, default=HERE / ".env", help="operator-prepared Compose env file")
    return parser


@contextmanager
def exclusive():
    path = Path(tempfile.gettempdir()) / "ownbot-deployment-proof.lock"
    try:
        descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW, 0o600)
        with os.fdopen(descriptor, "wb") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            yield
    except BlockingIOError:
        raise ProofError("Another deployment proof is in progress on this host.") from None


class Compose:
    def __init__(self, project, env_file, *, computers, env=DOCKER_ENV):
        self.project = project
        self.env = env
        self.compose = (*DOCKER, "compose", "--project-name", project, "--env-file", str(env_file.resolve()),
                        "-f", str(HERE / "docker-compose.prod.yml"))
        if computers:
            self.compose += ("-f", str(HERE / "docker-compose.computers.yml"))

    def run(self, *args, failure, input=None, timeout=360):
        return command((*self.compose, *args), failure, input=input, timeout=timeout, env=self.env)


class Target(Compose):
    def __init__(self, project, env_file):
        if not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,47}", project) or project == PRODUCTION:
            raise ProofError("Choose a fresh Compose project name distinct from ownbot-production.")
        super().__init__(project, env_file, computers=True)

    @staticmethod
    def resources(label, failure):
        return any(command((*DOCKER, resource, "ls", *options, "--quiet", "--filter", f"label={label}"), failure)
                   for resource, options in RESOURCES)

    @staticmethod
    def volume_names(failure):
        return set(command((*DOCKER, "volume", "ls", "--format", "{{.Name}}"), failure).splitlines())

    def check_fresh(self, ports):
        for label in (f"com.docker.compose.project={self.project}", f"com.docker.compose.project={PRODUCTION}",
                      "ownbot.deployment=production"):
            if self.resources(label, "Could not inspect Docker resources on the staging host."):
                raise ProofError("The target or OwnBot production resources already exist on this host.")
        existing = self.volume_names("Could not inspect staging volumes.")
        reserved = {f"{project}_{volume}" for project in (self.project, PRODUCTION)
                    for volume in ("postgres", "artifacts", "caddy_data", "supervisor_state", "garage_data",
                                   "supervisor_socket", "model_gateway_socket", "wal_spool")}
        if existing.intersection(reserved):
            raise ProofError("A destination or production volume already exists.")
        networks = command((*DOCKER, "network", "ls", "--format", "{{.Name}}"),
                           "Could not inspect staging networks.").splitlines()
        if any(name in networks for name in (f"{self.project}_database", f"{self.project}_application",
                                             f"{self.project}_object_storage")):
            raise ProofError("The destination network already exists.")
        socket_filter = " or ".join(f"sport = :{port}" for port in ports)
        if command(("ss", "-H", "-ltn", socket_filter), "Could not inspect the staging host's listening ports."):
            raise ProofError("A required staging TCP port is already in use.")
        self.run("config", "--quiet", failure="The staging Compose configuration is invalid.")

    def remove(self):
        self.run("down", "--volumes", "--remove-orphans", failure="Compose cleanup failed. Inspect the staging project.")
        if self.resources(f"com.docker.compose.project={self.project}", "Could not verify Compose cleanup."):
            raise ProofError("Compose cleanup left resources in the staging project.")

    def app_db(self, program, *args):
        # The bootstrap password stays in the Postgres container's environment.
        return (*self.compose, "exec", "-T", "postgres", "sh", "-c",
                'export PGPASSWORD="$OWNBOT_DB_PASSWORD"; exec "$@"', "app-db", program, *args)


def execute(main):
    def interrupted(_signal, _frame):
        raise KeyboardInterrupt

    for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        signal.signal(sig, interrupted)
    try:
        main()
    except ProofError as error:
        sys.exit(str(error))
    except ValueError:
        sys.exit("Invalid deployment arguments or response.")
    except (OSError, subprocess.SubprocessError):
        sys.exit("A deployment proof operation failed.")
    except KeyboardInterrupt:
        sys.exit("Deployment proof interrupted.")

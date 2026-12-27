#!/usr/bin/env python3
"""Recover a backup.sh snapshot into an empty staging project."""

from contextlib import contextmanager
import hashlib
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile

from deployment import APP_LOGIN, DOCKER, DOCKER_ENV, PRODUCTION, PSQL, UP, ProofError, Target
from deployment import arguments, command, exclusive, execute


DUMP = "postgres.dump"
MANIFEST = "SHA256SUMS"
CIPHERTEXT = "snapshot.tar.age"
COMPOSE_PROJECT = "com.docker.compose.project"
COMPOSE_VOLUME = "com.docker.compose.volume"
TABLES = ("users", "bots", "threads", "messages", "events")
PERSONAL_HOME_PREFIX = "ownbot-ph-"
VOLUME_FILE = re.compile(r"volumes/(ownbot-production(?:_(?:artifacts|caddy_data|supervisor_state|model_gateway_accounts)|"
                         rf"-[a-zA-Z0-9][a-zA-Z0-9_.-]*)|{PERSONAL_HOME_PREFIX}[0-9a-f]{{64}})\.(tgz|labels)")
OWNER_HOME = re.compile(rf"{PRODUCTION}-provider-home-([a-z0-9]+)")
COPY_COUNTS = r"""
  !in_copy && /^COPY public\.[a-z]+ \(/ {
    name = substr($2, 8)
    if (name in counts) exit 1
    counts[name] = 0
    in_copy = 1
    next
  }
  in_copy && $0 == "\\." { in_copy = 0; next }
  in_copy { counts[name]++ }
  END {
    if (in_copy) exit 1
    for (name in counts) printf "%s|%.0f\n", name, counts[name]
  }
"""


def digest(stream, destination=None):
    sha = hashlib.sha256()
    for chunk in iter(lambda: stream.read(1024 * 1024), b""):
        sha.update(chunk)
        if destination is not None:
            destination.write(chunk)
    return sha.hexdigest()


def metadata(stream, limit):
    data = stream.read(limit + 1)
    if len(data) > limit:
        raise ProofError("Snapshot metadata exceeds the supported size.")
    return data


def parse_manifest(data, allowed):
    checksums = {}
    for line in data.decode("ascii").splitlines():
        match = re.fullmatch(r"([0-9a-f]{64})  (.+)", line)
        if not match or not allowed(match[2]) or match[2] in checksums:
            raise ProofError("The snapshot checksum manifest contains an unexpected entry.")
        checksums[match[2]] = match[1]
    return checksums


class Snapshot:
    def __init__(self, path, identity):
        if path.is_symlink() or not path.is_dir():
            raise ProofError("Choose a completed snapshot directory.")
        self.path = path
        self.identity = identity
        encrypted = path / CIPHERTEXT
        self.encrypted = encrypted.exists() or encrypted.is_symlink()
        if self.encrypted:
            if identity is None or not identity.is_file() or not shutil.which("age"):
                raise ProofError("An encrypted snapshot requires age and a readable --identity file.")
            with self.file(path / MANIFEST) as manifest, self.file(encrypted) as ciphertext:
                expected = parse_manifest(metadata(manifest, 1024), lambda name: name == CIPHERTEXT)
                if expected != {CIPHERTEXT: digest(ciphertext)}:
                    raise ProofError("Encrypted snapshot checksum verification failed.")

    @staticmethod
    def file(path):
        if not path.is_file() or path.is_symlink():
            raise ProofError("The snapshot is missing a regular file or contains a symlink.")
        return path.open("rb")

    def plain_members(self):
        volumes = self.path / "volumes"
        if volumes.is_symlink() or not volumes.is_dir():
            raise ProofError("The snapshot is missing its volumes directory.")
        for member in (self.path / DUMP, self.path / MANIFEST, *sorted(volumes.iterdir())):
            name = member.relative_to(self.path).as_posix()
            if name not in (DUMP, MANIFEST) and not VOLUME_FILE.fullmatch(name):
                raise ProofError("The snapshot contains an unexpected volume file.")
            with self.file(member) as stream:
                yield name, stream

    @staticmethod
    def archive_members(archive):
        for member in archive:
            if member.name == "volumes" and member.isdir():
                continue
            if not member.isreg() or (member.name not in (DUMP, MANIFEST) and not VOLUME_FILE.fullmatch(member.name)):
                raise ProofError("The encrypted snapshot contains an unexpected archive member.")
            with archive.extractfile(member) as stream:
                yield member.name, stream

    @contextmanager
    def members(self):
        if not self.encrypted:
            yield self.plain_members()
            return
        with subprocess.Popen(("age", "--decrypt", "--identity", str(self.identity), str(self.path / CIPHERTEXT)),
                              stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as age:
            try:
                with tarfile.open(fileobj=age.stdout, mode="r|") as archive:
                    yield self.archive_members(archive)
                # GNU tar may stop at a padding block before age authenticates the final chunk.
                while age.stdout.read(1024 * 1024):
                    pass
                if age.wait() != 0:
                    raise ProofError("Could not decrypt and authenticate the complete snapshot.")
            except tarfile.TarError:
                raise ProofError("Could not decrypt or read the snapshot archive.") from None
            finally:
                if age.poll() is None:
                    age.kill()

    def verify(self):
        actual = {}
        labels = {}
        manifest = None
        with self.members() as members:
            for name, stream in members:
                if name in actual or (name == MANIFEST and manifest is not None):
                    raise ProofError("The snapshot contains a duplicate archive member.")
                if name == MANIFEST:
                    manifest = metadata(stream, 4 * 1024 * 1024)
                elif name.endswith(".labels"):
                    data = metadata(stream, 64 * 1024)
                    labels[name.removesuffix(".labels")] = data
                    actual[name] = hashlib.sha256(data).hexdigest()
                else:
                    actual[name] = digest(stream)
        if manifest is None or DUMP not in actual:
            raise ProofError("The snapshot is missing its dump or checksum manifest.")
        expected = parse_manifest(manifest, lambda name: name == DUMP or VOLUME_FILE.fullmatch(name))
        if actual != expected:
            raise ProofError("Snapshot checksum verification failed.")
        if {key + ".tgz" for key in labels} != {key for key in expected if key.endswith(".tgz")}:
            raise ProofError("Every volume archive must have a matching label file.")
        return expected, labels


def personal_home_matches(name, labels):
    ref = labels.get("ownbot.provider-home-ref", "")
    generation = labels.get("ownbot.provider-home-generation", "")
    if (labels.get("ownbot.provider-volume") != "personal-home"
            or not re.fullmatch(r"[a-z0-9]+", labels.get("ownbot.provider", ""))
            or not re.fullmatch(r"[0-9a-f]{64}", labels.get("ownbot.provider-owner", ""))
            or not re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", ref)
            or not re.fullmatch(r"[1-9][0-9]{0,9}", generation) or int(generation) > 2_147_483_647):
        return False
    # The supervisor hashes this JSON tuple to find the volume for the account's home reference.
    scope = json.dumps(["personal", "production", ref], separators=(",", ":"))
    return name == PERSONAL_HOME_PREFIX + hashlib.sha256(scope.encode()).hexdigest()


def target_volumes(project, archived):
    volumes = {}
    for prefix, data in archived.items():
        original = prefix.removeprefix("volumes/")
        labels = {}
        for line in data.decode().splitlines():
            if not line:
                continue
            key, separator, value = line.partition("=")
            if not separator or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]*", key) or key in labels:
                raise ProofError("Snapshot volume labels are invalid.")
            labels[key] = value
        if original.startswith(PRODUCTION + "_"):
            logical_name = original.removeprefix(PRODUCTION + "_")
            if labels.get(COMPOSE_PROJECT) != PRODUCTION or labels.get(COMPOSE_VOLUME) != logical_name:
                raise ProofError("Snapshot Compose volume labels do not match the volume name.")
            name = f"{project}_{logical_name}"
            labels[COMPOSE_PROJECT] = project
            # This hash belongs to the source Compose configuration. Compose adopts volumes without it.
            labels.pop("com.docker.compose.config-hash", None)
        else:
            if labels.get("ownbot.deployment") != "production":
                raise ProofError("Snapshot computer volume labels do not match the deployment.")
            if original.startswith(PERSONAL_HOME_PREFIX) and not personal_home_matches(original, labels):
                raise ProofError("Snapshot personal provider home labels do not match the volume name or scope.")
            if any(key.startswith("com.docker.compose.") for key in labels):
                owner_home = OWNER_HOME.fullmatch(original)
                if (owner_home is None or labels.get("ownbot.provider-volume") != "home"
                        or labels.get("ownbot.provider") != owner_home[1] or labels.get(COMPOSE_PROJECT) != PRODUCTION
                        or labels.get(COMPOSE_VOLUME) != f"{owner_home[1]}_owner_credentials"):
                    raise ProofError("Snapshot Compose labels do not match a production owner provider home.")
            # The supervisor derives these names from the fixed deployment namespace.
            name = original
        volumes[prefix + ".tgz"] = (name, labels)
    return volumes


def stream_command(args, stream, failure, *, capture=False):
    try:
        with subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE if capture else subprocess.DEVNULL,
                              stderr=subprocess.DEVNULL, env=DOCKER_ENV) as child:
            try:
                sha = digest(stream, child.stdin)
                child.stdin.close()
                output = child.stdout.read().decode() if capture else ""
                if child.wait() != 0:
                    raise ProofError(failure)
                return sha, output
            finally:
                if child.poll() is None:
                    child.kill()
    except (OSError, ValueError) as error:
        raise ProofError(failure) from error


def row_counts(output):
    rows = {}
    for line in output.splitlines():
        table, _, count = line.partition("|")
        if table not in TABLES or table in rows or not re.fullmatch(r"[0-9]+", count):
            raise ProofError("Could not verify key table row counts.")
        rows[table] = int(count)
    if rows.keys() != set(TABLES):
        raise ProofError("Could not verify every key table's row counts.")
    return rows


def expected_rows(snapshot, target, expected):
    # Count pg_dump's escaped, line-oriented COPY records without emitting or saving SQL.
    args = (*target.compose, "exec", "-T", "postgres", "bash", "-o", "pipefail", "-c",
            'pg_restore --data-only --schema=public --file=- "${@:2}" | awk "$1"',
            "count-copy", COPY_COUNTS, *(f"--table={table}" for table in TABLES))
    with snapshot.members() as members:
        for name, stream in members:
            if name == DUMP:
                sha, output = stream_command(args, stream, "Could not read source row counts from the dump.", capture=True)
                if sha != expected[DUMP]:
                    raise ProofError("The verified database dump changed during recovery.")
                return row_counts(output)
    raise ProofError("The verified database dump is missing.")


def restore(snapshot, target, expected, volumes, drill):
    target.check_fresh([15432])
    existing = target.volume_names("Could not list destination volumes.")
    if existing.intersection(name for name, _ in volumes.values()):
        raise ProofError("A destination volume already exists.")
    image = target.run("config", "--images", "postgres", failure="Could not resolve the Postgres image.")
    if not re.fullmatch(r"pgvector/pgvector:[a-zA-Z0-9_.-]+@sha256:[0-9a-f]{64}", image):
        raise ProofError("The configured Postgres image is not a pinned pgvector image.")

    managed = []
    complete = False
    try:
        for name, labels in volumes.values():
            options = [part for key, value in labels.items() for part in ("--label", f"{key}={value}")]
            if name.startswith((PRODUCTION + "-", PERSONAL_HOME_PREFIX)):
                managed.append(name)
            command((*DOCKER, "volume", "create", *options, name), "Could not create a fresh destination volume.")
        target.run(*UP, "--wait-timeout", "120", "postgres", failure="Fresh Postgres failed to become ready.")
        source_rows = expected_rows(snapshot, target, expected)
        seen = set()
        with snapshot.members() as members:
            for name, stream in members:
                if name == MANIFEST:
                    continue
                if name in seen or name not in expected:
                    raise ProofError("Snapshot contents changed during recovery.")
                seen.add(name)
                if name == DUMP:
                    args = target.app_db("pg_restore", "--no-owner", "--no-privileges", "--no-comments",
                                         "--single-transaction", "--exit-on-error", *APP_LOGIN)
                    sha, _ = stream_command(args, stream, "Postgres database restore failed.")
                elif name in volumes:
                    volume, _ = volumes[name]
                    args = (*DOCKER, "run", "--rm", "-i", "--pull=never", "--network", "none", "--read-only",
                            "--cap-drop", "ALL", "--cap-add", "CHOWN", "--cap-add", "DAC_OVERRIDE",
                            "--cap-add", "FOWNER", "--cap-add", "FSETID", "--security-opt", "no-new-privileges",
                            "--mount", f"type=volume,src={volume},dst=/archive,volume-nocopy",
                            "--entrypoint", "tar", image, "--numeric-owner", "--same-owner", "--same-permissions",
                            "-C", "/archive", "-xzf", "-")
                    sha, _ = stream_command(args, stream, "A volume archive failed to restore.")
                else:
                    sha = digest(stream)
                if sha != expected[name]:
                    raise ProofError("A verified snapshot member changed during recovery.")
        if seen != expected.keys():
            raise ProofError("A verified snapshot member is missing.")
        sql = " UNION ALL ".join(f"SELECT '{table}', count(*) FROM public.{table}" for table in TABLES)
        rows = row_counts(command(target.app_db(*PSQL, *APP_LOGIN, "--command", sql),
                                  "Could not query restored key table row counts."))
        if rows != source_rows:
            raise ProofError("Restored key table row counts differ from the dump.")
        for name, labels in volumes.values():
            found = command((*DOCKER, "volume", "inspect", "--format", "{{json .Labels}}", name),
                            "Could not inspect the restored volume labels.")
            if json.loads(found) != labels:
                raise ProofError("Restored volume labels differ from the snapshot.")
        complete = True
    finally:
        if drill or not complete:
            try:
                target.remove()
            finally:
                if managed:
                    existing = target.volume_names("Could not inspect managed volumes during cleanup.")
                    remaining = [name for name in managed if name in existing]
                    if remaining:
                        command((*DOCKER, "volume", "rm", *remaining), "Managed volume cleanup failed.")
    print("Verified row counts " + ", ".join(f"{table}={rows[table]}" for table in TABLES))
    print(f"Verified {len(volumes)} restored volume archives and their labels.")
    print("Backup drill complete. The staging stack was removed." if drill else
          "Restore complete. Only Postgres is running in the recovery project.")


def main():
    parser = arguments(__doc__)
    parser.add_argument("--identity", type=Path, help="age identity file for an encrypted snapshot")
    parser.add_argument("--drill", action="store_true", help="remove the recovery project and its volumes after verification")
    parser.add_argument("snapshot", type=Path, help="completed backup.sh snapshot directory")
    args = parser.parse_args()
    target = Target(args.project, args.env_file)
    with exclusive():
        snapshot = Snapshot(args.snapshot.absolute(), args.identity)
        expected, labels = snapshot.verify()
        restore(snapshot, target, expected, target_volumes(target.project, labels), args.drill)


if __name__ == "__main__":
    execute(main)

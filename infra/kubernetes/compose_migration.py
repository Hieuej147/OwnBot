"""Read a production Compose snapshot and plan its Kubernetes destinations."""

from contextlib import contextmanager
from dataclasses import dataclass, field
import hashlib
import json
from pathlib import Path
import re
import shutil
import subprocess
import tarfile
import tempfile

from deployment import ProofError
from restore import DUMP, CIPHERTEXT, MANIFEST, PRODUCTION, Snapshot, metadata, target_volumes


SOURCE_DEPLOYMENT = "production"
UUID = r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"
HEX = r"[0-9a-f]{64}"
PROVIDER = r"[a-z0-9]+"
COMPUTER_VOLUME = re.compile(rf"{PRODUCTION}-(w|b|cli)-([0-9a-f]{{32}})(?:-({PROVIDER})-gateway)?")
STATIC_CLAIMS = {
    f"{PRODUCTION}_model_gateway_accounts": "ownbot-gateway-accounts",
    f"{PRODUCTION}_caddy_data": "ownbot-edge-data",
    f"{PRODUCTION}-provider-home-claude": "ownbot-gateway-claude",
    f"{PRODUCTION}-provider-home-codex": "ownbot-gateway-codex",
}
TABLE_COLUMNS = {
    "users": ("id",),
    "bots": ("id", "user_id"),
    "bot_computers": ("user_id", "bot_id", "generation"),
    "gateway_provider_accounts": ("deployment",),
    "artifacts": ("user_id", "storage_key", "size_bytes", "sha256"),
}


@contextmanager
def stage_snapshot(path, identity, verify_checksums):
    snapshot = Snapshot(path, identity)
    names = {entry.name for entry in path.iterdir()}
    expected = {MANIFEST, CIPHERTEXT} if snapshot.encrypted else {MANIFEST, DUMP, "volumes"}
    if names - {".complete"} != expected or (".complete" in names and
            ((path / ".complete").is_symlink() or not (path / ".complete").is_file())):
        raise ProofError("The Compose snapshot directory has unexpected contents.")
    with tempfile.TemporaryDirectory(prefix="ownbot-compose-migrate-") as tmp:
        directory = Path(tmp)
        (directory / "volumes").mkdir()
        archived = {}
        seen = set()
        with snapshot.members() as members:
            for name, stream in members:
                if name in seen:
                    raise ProofError("The Compose snapshot contains a duplicate archive entry.")
                seen.add(name)
                with (directory / name).open("xb") as out:
                    if name.endswith(".labels") or name == MANIFEST:
                        data = metadata(stream, 4 * 1024 * 1024 if name == MANIFEST else 64 * 1024)
                        out.write(data)
                        if name.endswith(".labels"):
                            archived[name.removesuffix(".labels")] = data
                    else:
                        shutil.copyfileobj(stream, out)
        verify_checksums(directory, seen - {MANIFEST})
        if DUMP not in seen or {key + ".tgz" for key in archived} != {key for key in seen if key.endswith(".tgz")}:
            raise ProofError("The Compose snapshot needs a dump and matching labels for every volume.")
        yield directory, target_volumes(PRODUCTION, archived)


def dump_metadata(directory, run):
    """Read only migration metadata from COPY records. The dump's SQL is never executed locally."""
    rows = {table: [] for table in TABLE_COLUMNS}
    with (directory / "metadata").open("w+b") as out:
        run(("pg_restore", "--data-only", "--schema=public", "--file=-",
             *(f"--table={table}" for table in rows), str(directory / DUMP)),
            "Could not read Compose dump metadata. Install a compatible pg_restore client.",
            stdout=out, timeout=3600)
        out.seek(0)
        table = None
        seen = set()
        for line in out:
            line = line.rstrip(b"\r\n")
            if table is not None:
                if line == rb"\.":
                    table = None
                    continue
                values = line.split(b"\t")
                if len(values) != len(columns):
                    raise ProofError("The Compose dump contains invalid COPY metadata.")
                rows[table].append(tuple(values[index].decode("ascii") for index in indices))
                continue
            match = re.fullmatch(rb"COPY public\.([a-z_]+) \(([a-z_, ]+)\) FROM stdin;", line)
            if match:
                table = match[1].decode("ascii")
                columns = match[2].decode("ascii").split(", ")
                if table in seen or table not in rows or not set(TABLE_COLUMNS[table]) <= set(columns):
                    raise ProofError("The Compose dump contains unexpected COPY metadata.")
                seen.add(table)
                indices = [columns.index(column) for column in TABLE_COLUMNS[table]]
        if table is not None or not {"users", "bots"} <= seen:
            raise ProofError("The Compose dump is missing expected database metadata.")
    (directory / "metadata").unlink()
    return rows


def source_computer_owner(user, bot):
    return hashlib.sha256(f"ownbot.owner.v1|{SOURCE_DEPLOYMENT}|{user}|{bot}".encode()).hexdigest()


def scoped_computers(rows):
    computers = {}
    for bot, user in rows["bots"]:
        if not all(re.fullmatch(UUID, value) for value in (user, bot)):
            raise ProofError("The Compose dump contains invalid bot ownership.")
        computers[bot, source_computer_owner(user, bot)] = (user, 0)
    for user, bot, generation in rows["bot_computers"]:
        if (not all(re.fullmatch(UUID, value) for value in (user, bot))
                or not re.fullmatch(r"[0-9]{1,10}", generation) or int(generation) >= 2_147_483_647):
            raise ProofError("The Compose dump contains invalid computer metadata.")
        computers[bot, source_computer_owner(user, bot)] = (user, int(generation))
    return computers


def volume_entries(path):
    with tarfile.open(path, "r|gz") as archive:
        for member in archive:
            name = Path(member.name)
            if name != Path("."):
                yield name, member.isdir()


@dataclass
class Plan:
    claims: dict = field(default_factory=dict)
    computers: dict = field(default_factory=dict)
    skipped: list = field(default_factory=list)
    personal: set = field(default_factory=set)
    unmatched_personal: set = field(default_factory=set)
    account_store: bool = False


def volume_plan(directory, volumes, rows, args, settings, local_claim, verify_volume):
    plan = Plan()
    identities = scoped_computers(rows)
    members = {}
    for (user,) in rows["users"]:
        if not re.fullmatch(UUID, user):
            raise ProofError("The Compose dump contains an invalid member ID.")
        scope = json.dumps([SOURCE_DEPLOYMENT, user], separators=(",", ":"))
        members[hashlib.sha256(scope.encode()).hexdigest()] = user
    artifact_archive = f"volumes/{PRODUCTION}_artifacts.tgz"
    if args.source_artifact_store == "local" and artifact_archive not in volumes:
        raise ProofError("Local artifact storage requires the Compose artifacts volume in the snapshot.")

    for relative, (name, labels) in sorted(volumes.items()):
        path = directory / relative
        verify_volume(path)
        provider = labels.get("ownbot.provider", "")
        kind = labels.get("ownbot.provider-volume")
        if name.startswith("ownbot-ph-"):
            member = members.get(labels["ownbot.provider-owner"])
            if member:
                plan.personal.add((member, provider))
            else:
                plan.unmatched_personal.add((labels["ownbot.provider-owner"], provider))
        elif name == f"{PRODUCTION}_caddy_data" and not args.restore_caddy:
            plan.skipped.append("Caddy data (ACME can reissue certificates).")
        elif name in STATIC_CLAIMS:
            if "-provider-home-" in name and (kind != "home" or name != f"{PRODUCTION}-provider-home-{provider}"):
                raise ProofError("Compose owner provider home labels do not match its name.")
            plan.claims[relative] = STATIC_CLAIMS[name]
            if name == f"{PRODUCTION}_model_gateway_accounts":
                plan.account_store = True
        elif relative == artifact_archive:
            if args.source_artifact_store == "local":
                plan.claims[relative] = local_claim
            elif next(volume_entries(path), None):
                raise ProofError("The Compose artifact volume contains local data but the specified source is S3.")
            else:
                plan.skipped.append("Empty Compose local artifact volume (S3 source).")
        elif name == f"{PRODUCTION}_supervisor_state":
            if any(not is_dir and entry != Path("ownbot/production/provider-updates.json")
                   for entry, is_dir in volume_entries(path)):
                raise ProofError("Compose supervisor state contains data with no Kubernetes destination. "
                                 "Export workspace history and other supervisor state before moving.")
            plan.skipped.append("Docker supervisor directories and provider update metadata.")
        elif (kind == "runtime" and re.fullmatch(PROVIDER, provider)
              and re.fullmatch(rf"{PRODUCTION}-provider-runtime-{provider}-[a-zA-Z0-9._-]+", name)):
            plan.skipped.append(f"{provider} Docker runtime (provision a Kubernetes runtime separately).")
        elif kind == "home" and re.fullmatch(PROVIDER, provider) and name == f"{PRODUCTION}-provider-home-{provider}":
            if next(volume_entries(path), None):
                raise ProofError(f"The {provider} owner home contains data and has no Kubernetes gateway claim.")
            plan.skipped.append(f"Empty {provider} owner provider home.")
        elif match := COMPUTER_VOLUME.fullmatch(name):
            role, suffix, relay = match.groups()
            destination = {"w": "workspace", "b": "desktop", "cli": "relay-home"}[role]
            bot, owner = labels.get("ownbot.bot", ""), labels.get("ownbot.owner", "")
            identity = identities.get((bot, owner))
            if (not identity or labels.get("ownbot.managed") != "true" or
                labels.get("ownbot.kind") != {"w": "workspace", "b": "browser-profile", "cli": "cli-state"}[role] or
                suffix not in (bot.replace("-", ""), hashlib.sha256(f"{bot}|{owner}".encode()).hexdigest()[:32]) or
                (role == "cli") != bool(relay)):
                raise ProofError("A Compose computer volume has unsupported or mismatched ownership metadata.")
            if destination == "relay-home" and relay not in ("claude", "codex"):
                raise ProofError(f"The {relay} relay home has no Kubernetes destination.")
            if destination == "desktop" and settings.get("KUBERNETES_SANDBOX_SCREEN") != "true":
                if next(volume_entries(path), None):
                    raise ProofError("Enable KUBERNETES_SANDBOX_SCREEN to restore the Compose browser profiles.")
                plan.skipped.append("Empty browser profile (Kubernetes screen disabled).")
                continue
            user, generation = identity
            plan.computers[relative] = dict(userId=user, botId=bot, generation=generation + 1,
                                            kind=destination, provider=relay)
        else:
            raise ProofError("The Compose snapshot contains an unsupported volume. "
                             "Docker workspace revisions, Team storage and direct CLI state require separate recovery.")
    if rows["gateway_provider_accounts"] and not plan.account_store:
        raise ProofError("The Compose dump contains gateway accounts but its account store volume is missing.")
    return plan


def computer_claims(plan, cluster, settings, run):
    if not plan.computers:
        return {}
    options = dict(namespace=cluster.sandboxes, deployment=cluster.deployment,
                   storageSize=settings.get("KUBERNETES_SANDBOX_STORAGE_SIZE") or "10Gi",
                   homeStorageSize=settings.get("KUBERNETES_SANDBOX_HOME_STORAGE_SIZE") or "2Gi")
    if settings.get("KUBERNETES_SANDBOX_STORAGE_CLASS"):
        options["storageClass"] = settings["KUBERNETES_SANDBOX_STORAGE_CLASS"]
    data = json.dumps(dict(options=options, computers=list(plan.computers.values()))).encode()
    claims = run(("node", "--experimental-transform-types", str(Path(__file__).with_name("compose-claims.mjs"))),
                 "Could not compute provider PVCs. Use the project Node version and install workspace dependencies.",
                 data=data, stdout=subprocess.PIPE)
    return dict(zip(plan.computers, json.loads(claims), strict=True))

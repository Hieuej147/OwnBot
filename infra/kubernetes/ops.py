#!/usr/bin/env python3
"""Back up, restore, migrate, and update a digest-pinned OwnBot Kubernetes deployment."""

import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
from uuid import uuid4

INFRA = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(INFRA / "updater"), str(INFRA / "compose")]
import release
from deployment import ProofArguments, ProofError, execute
import compose_migration


POSTGRES_IMAGE = ("pgvector/pgvector:0.8.2-pg16-bookworm@"
                  "sha256:00ba258a66dac104fd5171074a0084462a64a1369d8513f3d0a634e2f24d15bc")
CONTROL_CLAIMS = ("ownbot-gateway-claude", "ownbot-gateway-codex", "ownbot-gateway-accounts", "ownbot-edge-data")
WORKSPACE = re.compile(r"ownbot-[0-9a-f]{38}(?:-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})?")
DESKTOP = re.compile(r"ownbot-[0-9a-f]{38}-desktop")
WORKSPACE_STATE = "ownbot.io/workspace-state"
WORKLOADS = {"api": "app", "worker": "app", "model-gateway": "app", "edge": "edge"}
SANDBOX_IMAGES = {"KUBERNETES_SANDBOX_COMPUTER_IMAGE": "agent-computer",
                  "KUBERNETES_SANDBOX_PROXY_IMAGE": "egress-proxy"}
DRAIN = ("node", "apps/server/src/scripts/host-drain.ts")
DUMP = "postgres.dump"
SUMS = "SHA256SUMS"
ENCRYPTED = "snapshot.tar.age"
WORKSPACES = "workspaces.json"
TRANSFER_TIMEOUT = 3600
RUN_ERRORS = (ProofError, OSError, ValueError, TypeError, KeyError, AttributeError, tarfile.TarError, KeyboardInterrupt)


def run(command, failure, *, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, data=None, timeout=120):
    try:
        return subprocess.run(command, stdin=stdin if data is None else None, input=data, stdout=stdout,
                              stderr=subprocess.DEVNULL, check=True, timeout=timeout).stdout
    except (OSError, subprocess.SubprocessError):
        raise ProofError(failure) from None


def sync_directory(directory):
    descriptor = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def write_json(path, value):
    with tempfile.NamedTemporaryFile("w", dir=path.parent, encoding="utf-8", delete=False) as stream:
        tmp = Path(stream.name)
        try:
            stream.write(json.dumps(value, indent=2, sort_keys=True) + "\n")
            stream.flush()
            os.fsync(stream.fileno())
            tmp.replace(path)
            sync_directory(path.parent)
        finally:
            tmp.unlink(missing_ok=True)


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def kubernetes_objects(data):
    # kubectl printers can emit a List or a stream of individual JSON objects.
    decoder = json.JSONDecoder()
    remaining = data.decode().strip()
    while remaining:
        obj, end = decoder.raw_decode(remaining)
        yield from obj["items"] if obj.get("kind", "").endswith("List") else (obj,)
        remaining = remaining[end:].lstrip()


def pinned_image(image):
    return bool(re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._:/-]*@sha256:[0-9a-f]{64}", image))


class Cluster:
    def __init__(self, args):
        self.context = args.context or run(("kubectl", "config", "current-context"),
                                           "Could not resolve the Kubernetes context.",
                                           stdout=subprocess.PIPE).decode().strip()
        if not self.context:
            raise ProofError("Select a Kubernetes context.")
        self.namespace = args.namespace
        self.sandboxes = args.sandbox_namespace
        self.deployment = args.deployment
        self.pg_image = args.postgres_image
        self.deadline = None
        if not pinned_image(self.pg_image):
            raise ProofError("Use a digest-pinned Postgres client image.")

    def kubectl(self, *args, failure, namespace=None, cluster_scope=False, timeout=120, **kwargs):
        if self.deadline is not None:
            timeout = min(timeout, self.deadline - time.monotonic())
            if timeout <= 0:
                raise ProofError("The operation exceeded its maintenance window.")
        scope = () if cluster_scope else ("-n", namespace or self.namespace)
        return run(("kubectl", "--context", self.context, *scope, *args), failure, timeout=timeout, **kwargs)

    def objects(self, *args, namespace=None):
        data = self.kubectl("get", *args, "-o", "json", namespace=namespace, stdout=subprocess.PIPE,
                            failure="Could not inspect Kubernetes resources.")
        return list(kubernetes_objects(data))

    def pod_exec(self, pod, *args, namespace=None, container="ops", **kwargs):
        interactive = ("-i",) if kwargs.get("data") is not None or "stdin" in kwargs else ()
        return self.kubectl("exec", *interactive, pod, "-c", container, "--", *args,
                            namespace=namespace, **kwargs)

    def drain(self, *args, timeout=60, stdout=subprocess.DEVNULL):
        return self.pod_exec("deployment/ownbot-worker", *DRAIN, *args, container="worker", timeout=timeout,
                             stdout=stdout, failure="Could not run host-drain in a worker pod.")

    def end_drain(self, owner, image):
        self.recovery_drain(("end", "--owner", owner), image)

    def recovery_drain(self, args, image, timeout=60):
        try:
            self.drain(*args, timeout=timeout)
        except ProofError:
            with self.job(image, database=True) as pod:
                self.pod_exec(pod, *DRAIN, *args, timeout=timeout,
                              failure="Could not manage the update drain from the recovery Job.")

    @contextmanager
    def job(self, image, *, database=False, claim=None, read_only=False, namespace=None, node=None):
        name = f"ownbot-ops-{uuid4().hex[:16]}"
        container = {
            "name": "ops", "image": image, "command": ["/bin/sleep", "infinity"],
            "securityContext": {"allowPrivilegeEscalation": False,
                                "capabilities": {"drop": ["ALL"]}},
        }
        spec = {"restartPolicy": "Never", "automountServiceAccountToken": False,
                "securityContext": {"seccompProfile": {"type": "RuntimeDefault"}}, "containers": [container]}
        if database:
            container["env"] = [{"name": "DATABASE_URL", "valueFrom": {"secretKeyRef": {
                "name": "ownbot-secrets", "key": "DATABASE_URL"}}}]
        if claim:
            container["securityContext"]["runAsUser"] = 0
            capabilities = ["DAC_OVERRIDE"]
            if not read_only:
                capabilities.extend(("CHOWN", "FOWNER", "FSETID"))
            container["securityContext"]["capabilities"]["add"] = capabilities
            container["volumeMounts"] = [{"name": "data", "mountPath": "/archive", "readOnly": read_only}]
            spec["volumes"] = [{"name": "data", "persistentVolumeClaim": {"claimName": claim, "readOnly": read_only}}]
        if node:
            spec["affinity"] = {"nodeAffinity": {"requiredDuringSchedulingIgnoredDuringExecution": {
                "nodeSelectorTerms": [{"matchFields": [{"key": "metadata.name", "operator": "In", "values": [node]}]}]
            }}}
        job = {"apiVersion": "batch/v1", "kind": "Job", "metadata": {"name": name},
               "spec": {"backoffLimit": 0, "activeDeadlineSeconds": TRANSFER_TIMEOUT + 300,
                        "ttlSecondsAfterFinished": 60, "template": {"spec": spec}}}
        try:
            self.kubectl("create", "-f", "-", data=json.dumps(job).encode(), namespace=namespace,
                         failure="Could not create the maintenance Job.")
            until = time.monotonic() + 120
            while not (pods := self.objects("pods", "-l", f"job-name={name}", namespace=namespace)):
                if time.monotonic() >= until:
                    raise ProofError("The maintenance Job did not create a pod.")
                time.sleep(1)
            pod = "pod/" + pods[0]["metadata"]["name"]
            self.kubectl("wait", "--for=condition=Ready", "--timeout=120s", pod, namespace=namespace,
                         timeout=135, failure="The maintenance Job pod did not become ready.")
            yield pod
        finally:
            # Delete even if create timed out, since it may have reached the server.
            deadline, self.deadline = self.deadline, None
            try:
                self.kubectl("delete", f"job/{name}", "--ignore-not-found", "--cascade=foreground",
                             "--timeout=60s", namespace=namespace, timeout=70,
                             failure="Could not remove the maintenance Job.")
            finally:
                self.deadline = deadline

    def postgres(self, pod, program, *args, **kwargs):
        # The URL expands inside the Job. It never enters local argv, stderr, or stdout.
        return self.pod_exec(pod, "sh", "-eu", "-c",
                             'program=$1; shift; exec "$program" --no-password --dbname="$DATABASE_URL" "$@"',
                             "postgres-client", program, *args, **kwargs)

    def claims(self, include_workspaces):
        control = {pvc["metadata"]["name"]: pvc for pvc in self.objects("pvc")}
        allowed = {(self.namespace, name): control[name] for name in CONTROL_CLAIMS if name in control}
        if include_workspaces:
            claims = self.objects("pvc", "-l", f"ownbot.io/deployment={self.deployment}", namespace=self.sandboxes)
            for pvc in claims:
                meta = pvc["metadata"]
                name, labels = meta["name"], meta.get("labels", {})
                kind = labels.get("ownbot.io/claim-kind")
                if labels.get("ownbot.io/deployment") == self.deployment and (
                    (kind == "workspace" and WORKSPACE.fullmatch(name)) or
                    (kind == "desktop" and DESKTOP.fullmatch(name))
                ):
                    allowed[self.sandboxes, name] = pvc
        return allowed

    def mounts(self, namespace):
        mounts = {}
        for pod in self.objects("pods", namespace=namespace):
            if pod.get("status", {}).get("phase") in ("Succeeded", "Failed"):
                continue
            spec = pod["spec"]
            for volume in spec.get("volumes", []):
                if "persistentVolumeClaim" in volume:
                    name = volume["persistentVolumeClaim"]["claimName"]
                    mounts.setdefault(name, set()).add(spec.get("nodeName"))
        return mounts

    def check_restore(self):
        deployments = {item["metadata"]["name"]: item for item in self.objects("deployments")}
        if all(deployments[f"ownbot-{workload}"]["spec"].get("replicas", 1) == 0
               and deployments[f"ownbot-{workload}"].get("status", {}).get("replicas", 0) == 0
               for workload in ("api", "worker")):
            pods = self.objects("pods", "-l", "app.kubernetes.io/name in (ownbot-api,ownbot-worker)")
            if not pods:
                return False

        failure = "Scale the API and worker to zero and wait for their pods to stop, or establish an idle host drain."
        try:
            status = json.loads(self.drain("status", stdout=subprocess.PIPE))
            expires_at = status["drain"]["expiresAt"]
            expires = datetime.fromisoformat(expires_at.replace("Z", "+00:00"))
            remaining = (expires - datetime.now(timezone.utc)).total_seconds() - 30
            if status["running"] == 0 and remaining > 0:
                self.deadline = time.monotonic() + min(remaining, TRANSFER_TIMEOUT)
                return True
        except (ProofError, ValueError, TypeError, KeyError):
            pass
        raise ProofError(failure)


def file_digest(path):
    if path.is_symlink() or not path.is_file():
        raise ProofError("The snapshot contains a missing or non-regular file.")
    with path.open("rb") as stream:
        checksum = hashlib.sha256()
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            checksum.update(chunk)
        return checksum.hexdigest()


def write_checksums(directory, names):
    (directory / SUMS).write_text("".join(f"{file_digest(directory / name)}  {name}\n" for name in sorted(names)),
                                 encoding="ascii")


def verify_checksums(directory, names):
    manifest = directory / SUMS
    if manifest.is_symlink() or not manifest.is_file() or manifest.stat().st_size > 4 * 1024 * 1024:
        raise ProofError("The snapshot checksum manifest is missing or invalid.")
    checksums = {}
    for line in manifest.read_text(encoding="ascii").splitlines():
        match = re.fullmatch(r"([0-9a-f]{64})  (.+)", line)
        if not match or match[2] not in names or match[2] in checksums:
            raise ProofError("The snapshot checksum manifest has an unexpected entry.")
        checksums[match[2]] = match[1]
    if checksums != {name: file_digest(directory / name) for name in names}:
        raise ProofError("Snapshot checksum verification failed.")


def volume_file(namespace, name):
    return f"volumes/{namespace}--{name}.tgz"


def archive_path(name):
    path = Path(name)
    if path.is_absolute() or ".." in path.parts or path.parts[:1] == ("lost+found",):
        raise ProofError("A PVC archive contains an unsafe path.")
    return path


def verify_volume(path):
    links = set()
    paths = set()
    regular = set()
    with tarfile.open(path, "r|gz") as archive:
        for member in archive:
            name = archive_path(member.name)
            if name in paths or (name == Path(".") and not member.isdir()):
                raise ProofError("A PVC archive contains an invalid member.")
            if member.issym():
                links.add(name)
            elif member.isfile():
                regular.add(name)
            elif member.islnk():
                if archive_path(member.linkname) not in regular:
                    raise ProofError("A PVC archive contains an invalid hard link.")
            elif not member.isdir():
                raise ProofError("A PVC archive contains an unsupported file type.")
            paths.add(name)
    if any(not links.isdisjoint(name.parents) for name in paths):
        raise ProofError("A PVC archive contains a path below a symbolic link.")


def backup(cluster, destination, recipients, include_workspaces):
    destination.mkdir(mode=0o700, parents=True, exist_ok=True)
    if recipients:
        run(("age", "--encrypt", "--recipients-file", str(recipients)),
            "Backup needs age and a valid public recipients file.")
    with tempfile.TemporaryDirectory(prefix=".ownbot-backup-", dir=destination) as tmp:
        raw = Path(tmp) / "raw"
        (raw / "volumes").mkdir(parents=True)
        claims = cluster.claims(include_workspaces)
        mounts = {ns: cluster.mounts(ns) for ns in {namespace for namespace, _ in claims}}
        names = {DUMP}
        with cluster.job(cluster.pg_image, database=True) as pod:
            with (raw / DUMP).open("wb") as out:
                cluster.postgres(pod, "pg_dump", "--format=custom", "--exclude-table-data=public.host_drain",
                                 stdout=out, timeout=TRANSFER_TIMEOUT, failure="Postgres backup failed.")
            with (raw / DUMP).open("rb") as dump:
                cluster.pod_exec(pod, "pg_restore", "--list", stdin=dump, failure="Could not verify the Postgres dump.")
        workspace_states = {}
        for (namespace, name), pvc in sorted(claims.items()):
            nodes = mounts[namespace].get(name, set()) - {None}
            node = sorted(nodes)[0] if nodes else None
            relative = volume_file(namespace, name)
            with cluster.job(cluster.pg_image, claim=name, read_only=True, namespace=namespace, node=node) as pod:
                with (raw / relative).open("wb") as out:
                    cluster.pod_exec(pod, "tar", "--numeric-owner", "--exclude=./lost+found", "-C", "/archive",
                                     "-czf", "-", ".", namespace=namespace, stdout=out, timeout=TRANSFER_TIMEOUT,
                                     failure="Could not archive the PVC.")
            verify_volume(raw / relative)
            names.add(relative)
            state = pvc["metadata"].get("annotations", {}).get(WORKSPACE_STATE)
            if namespace == cluster.sandboxes and name not in CONTROL_CLAIMS and state is not None:
                workspace_states[relative] = state
        if workspace_states:
            write_json(raw / WORKSPACES, workspace_states)
            names.add(WORKSPACES)
        write_checksums(raw, names)
        publish = raw
        if recipients:
            publish = Path(tmp) / "encrypted"
            publish.mkdir()
            bundle = Path(tmp) / "snapshot.tar"
            with tarfile.open(bundle, "w") as archive:
                for name in sorted(names | {SUMS}):
                    archive.add(raw / name, arcname=name, recursive=False)
            run(("age", "--encrypt", "--recipients-file", str(recipients), "--output", str(publish / ENCRYPTED),
                 str(bundle)), "Could not encrypt the snapshot.", timeout=TRANSFER_TIMEOUT)
            write_checksums(publish, {ENCRYPTED})
        for path in publish.rglob("*"):
            if path.is_file():
                with path.open("rb") as stream:
                    os.fsync(stream.fileno())
        if (publish / "volumes").is_dir():
            sync_directory(publish / "volumes")
        sync_directory(publish)
        stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        snapshot = destination / f"ownbot-{stamp}-{uuid4().hex[:8]}"
        publish.rename(snapshot)
        sync_directory(destination)
    print(f"Local backup complete: {snapshot.name}")
    return snapshot


@contextmanager
def snapshot_files(snapshot, identity, allowed):
    if snapshot.is_symlink() or not snapshot.is_dir():
        raise ProofError("Choose a completed snapshot directory.")
    files = {path.name for path in snapshot.iterdir()}
    if ENCRYPTED not in files:
        if "volumes" not in files or files - {DUMP, SUMS, WORKSPACES, "volumes"}:
            raise ProofError("The snapshot directory has unexpected contents.")
        volumes = snapshot / "volumes"
        if volumes.is_symlink() or not volumes.is_dir():
            raise ProofError("The snapshot volumes directory is invalid.")
        names = files - {"volumes", SUMS}
        yield snapshot, names | {f"volumes/{path.name}" for path in volumes.iterdir()}
        return

    if files != {SUMS, ENCRYPTED}:
        raise ProofError("The encrypted snapshot directory has unexpected contents.")
    verify_checksums(snapshot, {ENCRYPTED})
    if not identity:
        raise ProofError("An encrypted snapshot requires --identity.")
    with tempfile.TemporaryDirectory(prefix="ownbot-k8s-restore-") as tmp:
        directory = Path(tmp)
        (directory / "volumes").mkdir()
        bundle = directory / "bundle.tar"
        with bundle.open("wb") as out:
            run(("age", "--decrypt", "--identity", str(identity), str(snapshot / ENCRYPTED)),
                "Could not decrypt and authenticate the snapshot.", stdout=out, timeout=TRANSFER_TIMEOUT)
        names = set()
        with tarfile.open(bundle, "r|") as archive:
            for member in archive:
                if (not member.isreg() or member.name in names or
                    member.name not in allowed | {SUMS, DUMP, WORKSPACES}):
                    raise ProofError("The snapshot contains an unknown PVC or archive entry.")
                with archive.extractfile(member) as source, (directory / member.name).open("xb") as out:
                    shutil.copyfileobj(source, out)
                names.add(member.name)
        bundle.unlink()
        yield directory, names - {SUMS}


EMPTY_ARCHIVE = 'entry=$(find /archive -mindepth 1 -maxdepth 1 ! -name lost+found -print -quit); test -z "$entry"'
RESTORE_TAR = EMPTY_ARCHIVE + ' && exec tar --numeric-owner --same-owner --same-permissions -C /archive -xzf -'
EMPTY_DATABASE = """
SELECT NOT EXISTS (
  SELECT FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname !~ '^pg_'
    AND c.relkind IN ('r', 'p', 'f', 'm', 'v', 'S')
    AND NOT EXISTS (
      SELECT FROM pg_catalog.pg_depend d
      WHERE d.classid = 'pg_catalog.pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e'
    )
)
"""


def restore_database(cluster, directory, drained, *, require_fresh=False):
    with cluster.job(cluster.pg_image, database=True) as pod:
        if require_fresh and cluster.postgres(pod, "psql", "-XAtq", "-v", "ON_ERROR_STOP=1", "-c", EMPTY_DATABASE,
                                              stdout=subprocess.PIPE,
                                              failure="Could not check the destination database.").strip() != b"t":
            raise ProofError("Compose migration requires an empty destination Postgres database.")
        with (directory / DUMP).open("rb") as dump:
            toc = cluster.pod_exec(pod, "pg_restore", "--list", stdin=dump, stdout=subprocess.PIPE,
                                   failure="Could not verify the Postgres dump.")
        options = ["--single-transaction", "--exit-on-error", "--no-owner", "--no-privileges"]
        if require_fresh:
            options.append("--no-comments")
        if drained:
            # Keep the destination's existing drain table and row through the restore transaction.
            drain_entry = re.compile(rb"^\d+; \d+ \d+ (?:(?:TABLE(?: DATA)?|CONSTRAINT) public host_drain |SCHEMA - public )")
            filtered = b"\n".join(line for line in toc.splitlines() if not drain_entry.match(line)) + b"\n"
            cluster.pod_exec(pod, "sh", "-eu", "-c", "cat > /tmp/ownbot-restore-list", data=filtered,
                             failure="Could not stage the Postgres restore list.")
            options.extend(("--use-list=/tmp/ownbot-restore-list", "--clean", "--if-exists"))
        with (directory / DUMP).open("rb") as dump:
            cluster.postgres(pod, "pg_restore", *options, stdin=dump, timeout=TRANSFER_TIMEOUT,
                             failure="Postgres restore failed.")


def production_migrations(cluster, image):
    with cluster.job(image, database=True) as pod:
        cluster.pod_exec(pod, "node", "packages/db/src/migrate-production.ts", timeout=900,
                         failure="OwnBot production migrations failed.")


def check_empty_claim(cluster, namespace, name):
    with cluster.job(cluster.pg_image, claim=name, read_only=True, namespace=namespace) as pod:
        cluster.pod_exec(pod, "sh", "-eu", "-c", EMPTY_ARCHIVE, namespace=namespace,
                         failure="Restore requires empty destination PVCs.")


def restore_claim(cluster, archive_path, namespace, name, *, desktop=False):
    command = RESTORE_TAR
    if desktop:
        # The Kubernetes desktop mounts the profile subdirectory of the claim.
        command += " --transform='flags=rh;s,^\\.,./profile,'"
    with cluster.job(cluster.pg_image, claim=name, namespace=namespace) as pod:
        with archive_path.open("rb") as archive:
            cluster.pod_exec(pod, "sh", "-eu", "-c", command, stdin=archive, namespace=namespace,
                             timeout=TRANSFER_TIMEOUT, failure="Could not restore the PVC archive.")


def restore(cluster, snapshot, identity):
    drained = cluster.check_restore()
    claims = cluster.claims(include_workspaces=True)
    allowed = {volume_file(*claim): claim for claim in claims}
    with snapshot_files(snapshot, identity, set(allowed)) as (directory, names):
        volumes = names - {DUMP, WORKSPACES}
        if not volumes <= allowed.keys():
            raise ProofError("The snapshot contains an unknown PVC.")
        if DUMP not in names:
            raise ProofError("The snapshot is missing its Postgres dump.")
        verify_checksums(directory, names)
        states = read_json(directory / WORKSPACES) if WORKSPACES in names else {}
        if not isinstance(states, dict) or any(
            relative not in volumes or allowed[relative][0] != cluster.sandboxes or
            not re.fullmatch(r"ownbot-[0-9a-f]{38}", allowed[relative][1]) or
            not isinstance(state, str) or not isinstance(json.loads(state), dict)
            for relative, state in states.items()
        ):
            raise ProofError("The snapshot has invalid workspace metadata.")
        mounts = {ns: cluster.mounts(ns) for ns in {allowed[relative][0] for relative in volumes}}
        for relative in sorted(volumes):
            verify_volume(directory / relative)
            namespace, name = allowed[relative]
            if name in mounts[namespace]:
                raise ProofError("Stop workloads using the backup PVCs before restoring.")
            check_empty_claim(cluster, namespace, name)
        restore_database(cluster, directory, drained)
        for relative in sorted(volumes):
            namespace, name = allowed[relative]
            restore_claim(cluster, directory / relative, namespace, name)
        for relative, state in states.items():
            namespace, name = allowed[relative]
            cluster.kubectl("patch", f"pvc/{name}", "--type=merge", "--patch-file=/dev/stdin",
                            data=json.dumps({"metadata": {"annotations": {WORKSPACE_STATE: state}}}).encode(),
                            namespace=namespace, failure="Could not restore workspace selection metadata.")
    print("Restore complete. Resume workloads after verifying the restored data.")


MIGRATION_SETTINGS = (
    "ARTIFACT_STORE", "ARTIFACTS_DIR", "S3_BUCKET", "SANDBOX_DEPLOYMENT", "KUBERNETES_SANDBOX_NAMESPACE",
    "KUBERNETES_SANDBOX_SCREEN", "KUBERNETES_SANDBOX_STORAGE_CLASS", "KUBERNETES_SANDBOX_STORAGE_SIZE",
    "KUBERNETES_SANDBOX_HOME_STORAGE_SIZE",
)


def migration_settings(cluster, deployments):
    config, = cluster.objects("configmap", "ownbot-config")
    config = config.get("data", {})
    settings = []
    specs = []
    for role in ("api", "worker"):
        containers = deployments[f"ownbot-{role}"]["spec"]["template"]["spec"]
        app, = (container for container in containers["containers"] if container["name"] == role)
        env_from = app.get("envFrom", [])
        if not any(entry.get("configMapRef", {}).get("name") == "ownbot-config" and not entry.get("prefix")
                   for entry in env_from):
            raise ProofError("API and worker must read migration settings from ownbot-config.")
        effective = {key: config.get(key, "").strip() for key in MIGRATION_SETTINGS}
        for entry in app.get("env", []):
            if entry["name"] in effective:
                if "value" not in entry:
                    raise ProofError("Use ownbot-config or literal values for migration settings.")
                effective[entry["name"]] = entry["value"].strip()
        settings.append(effective)
        specs.append((app, containers.get("volumes", [])))
    if settings[0] != settings[1]:
        raise ProofError("API and worker migration settings must agree.")
    settings = settings[0]
    if ((settings["SANDBOX_DEPLOYMENT"] or "dev") != cluster.deployment
        or (settings["KUBERNETES_SANDBOX_NAMESPACE"] or "ownbot-sandboxes") != cluster.sandboxes):
        raise ProofError("Select --deployment and --sandbox-namespace to match the sandbox configuration.")
    return settings, specs


def artifact_destination(args, settings, specs):
    store = settings["ARTIFACT_STORE"] or "local"
    if store != args.source_artifact_store:
        raise ProofError("The target ARTIFACT_STORE must match the Compose artifact storage kind.")
    if store == "s3":
        if not (args.s3_artifacts and args.s3_remote and re.fullmatch(r"[a-zA-Z0-9_][a-zA-Z0-9_-]*", args.s3_remote)
                and re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9.-]*", settings["S3_BUCKET"])):
            raise ProofError("S3 migration needs a separate --s3-artifacts backup, --s3-remote and the target S3_BUCKET.")
        return None
    if args.s3_artifacts or args.s3_remote or args.rclone_config:
        raise ProofError("The S3 migration options require an S3 artifact store.")
    directory = settings["ARTIFACTS_DIR"] or "/app/data/artifacts"
    if not Path(directory).is_absolute():
        raise ProofError("Set an absolute ARTIFACTS_DIR on the API and worker.")
    claims = set()
    for app, volumes in specs:
        mounts = [mount for mount in app.get("volumeMounts", [])
                  if mount["mountPath"] == directory and not any(mount.get(key) for key in
                                                                 ("readOnly", "subPath", "subPathExpr"))]
        claim = next((volume.get("persistentVolumeClaim", {}) for volume in volumes
                      if len(mounts) == 1 and volume["name"] == mounts[0]["name"]), {})
        if not claim or claim.get("readOnly"):
            raise ProofError("Mount the artifact PVC root read-write at ARTIFACTS_DIR in both API and worker.")
        claims.add(claim["claimName"])
    if len(claims) != 1:
        raise ProofError("API and worker must use the same artifact PVC.")
    return claims.pop()


def s3_transfer(args, settings, rows):
    source = args.s3_artifacts.absolute()
    if source.is_symlink() or not source.is_dir():
        raise ProofError("Choose the local backup directory containing the S3 artifacts prefix contents.")
    for path in source.rglob("*"):
        parts = path.relative_to(source).parts
        if (path.is_symlink() or not all(re.fullmatch(compose_migration.UUID, part) for part in parts)
            or not ((len(parts) == 1 and path.is_dir()) or (len(parts) == 2 and path.is_file()))):
            raise ProofError("The S3 backup must contain only artifact objects under their member IDs.")
    for user, key, size, checksum in rows["artifacts"]:
        if (not all(re.fullmatch(compose_migration.UUID, value) for value in (user, key))
            or not re.fullmatch(r"[0-9]+", size) or not re.fullmatch(compose_migration.HEX, checksum)):
            raise ProofError("The dump has invalid S3 artifact metadata.")
        path = source / user / key
        if not path.is_file() or path.stat().st_size != int(size) or file_digest(path) != checksum:
            raise ProofError("The S3 backup is missing an artifact or its checksum does not match the dump.")
    remote = f'{args.s3_remote}:{settings["S3_BUCKET"]}/artifacts'
    command = ("rclone", "--config", str(args.rclone_config)) if args.rclone_config else ("rclone",)
    return command, str(source), remote


def migrate_from_compose(cluster, args):
    with compose_migration.stage_snapshot(args.archive, args.identity, verify_checksums) as (directory, volumes):
        deployments = {item["metadata"]["name"]: item for item in cluster.objects("deployments")}
        if (not {"ownbot-api", "ownbot-worker", "ownbot-edge"} <= deployments.keys() or
            any(deployments[name]["spec"].get("replicas", 1) != 0 or
                deployments[name].get("status", {}).get("replicas", 0) != 0
                for name in (f"ownbot-{role}" for role in WORKLOADS) if name in deployments) or
            cluster.objects("pods", "-l", "app.kubernetes.io/name in "
                            "(ownbot-api,ownbot-worker,ownbot-model-gateway,ownbot-edge)") or
            cluster.objects("pods", namespace=cluster.sandboxes)):
            raise ProofError("Scale API, worker, gateway and edge to zero and wait for their pods and sandbox pods to stop.")
        settings, specs = migration_settings(cluster, deployments)
        local_claim = artifact_destination(args, settings, specs)
        image = specs[0][0]["image"]
        if not pinned_image(image):
            raise ProofError("The target API must use a digest-pinned image for production migrations.")
        rows = compose_migration.dump_metadata(directory, run)
        plan = compose_migration.volume_plan(directory, volumes, rows, args, settings, local_claim, verify_volume)
        if rows["gateway_provider_accounts"] and {scope for (scope,) in rows["gateway_provider_accounts"]} != {cluster.deployment}:
            raise ProofError("Gateway accounts require the original SANDBOX_DEPLOYMENT on API, worker and gateway. "
                             "For Compose set it to production and use --deployment production.")
        if plan.account_store and "ownbot-model-gateway" in deployments:
            gateway, = (c for c in deployments["ownbot-model-gateway"]["spec"]["template"]["spec"]["containers"]
                        if c["name"] == "model-gateway")
            deployment = next((item.get("value") for item in gateway.get("env", [])
                               if item["name"] == "SANDBOX_DEPLOYMENT"), None)
            if deployment != cluster.deployment:
                raise ProofError("Set the gateway SANDBOX_DEPLOYMENT to the same value as API and worker.")
        s3 = s3_transfer(args, settings, rows) if args.source_artifact_store == "s3" else None
        dynamic = compose_migration.computer_claims(plan, cluster, settings, run)
        targets = {relative: (cluster.namespace, name) for relative, name in plan.claims.items()}
        targets.update({relative: (cluster.sandboxes, pvc["metadata"]["name"]) for relative, pvc in dynamic.items()})
        if len(set(targets.values())) != len(targets):
            raise ProofError("Multiple Compose volumes map to the same destination PVC.")
        namespaces = {ns for ns, _ in targets.values()}
        existing = {(ns, item["metadata"]["name"]): item for ns in namespaces for item in cluster.objects("pvc", namespace=ns)}
        mounts = {ns: cluster.mounts(ns) for ns in namespaces}
        for relative, target in targets.items():
            ns, name = target
            if name in mounts[ns]:
                raise ProofError("Stop workloads using the destination PVCs before migrating.")
            pvc = existing.get(target)
            if pvc is None and relative not in dynamic:
                raise ProofError(f"Provision the destination PVC {ns}/{name} before migrating.")
            if pvc is not None:
                meta = pvc["metadata"]
                expected = dynamic[relative]["metadata"] if relative in dynamic else {}
                if meta.get("deletionTimestamp") or WORKSPACE_STATE in meta.get("annotations", {}) or any(
                    meta.get(field, {}).get(key) != value
                    for field in ("labels", "annotations") for key, value in expected.get(field, {}).items()
                    if key not in ("ownbot.io/bot", "ownbot.io/generation")
                ):
                    raise ProofError("An existing destination PVC has incompatible ownership or workspace state.")

        print("Postgres dump -> external Postgres, followed by production migrations.")
        for relative, (ns, name) in sorted(targets.items()):
            print(f'{volumes[relative][0]} -> {ns}/{name}')
        if s3:
            print("Separate S3 artifact backup -> target bucket artifacts prefix.")
        for item in sorted(set(plan.skipped)):
            print(f"Skipped {item}")
        for member, provider in sorted(plan.personal):
            print(f"Skipped personal provider home for member {member} ({provider}). Reconnect through gateway sign-in.")
        for scope, provider in sorted(plan.unmatched_personal):
            print(f"Skipped personal provider home for unmatched Compose member scope {scope} ({provider}).")
        if plan.account_store:
            print("Copy the original MODEL_GATEWAY_ACCOUNT_STORE_KEY into the ownbot-gateway-accounts Secret.")
        if not args.apply:
            print("Dry run complete. --apply checks destination emptiness and writes the migration.")
            return

        if s3:
            command, source, remote = s3
            if run((*command, "lsf", "--max-depth", "1", remote), "Could not inspect the target S3 artifacts prefix.",
                   stdout=subprocess.PIPE).strip():
                raise ProofError("Compose migration requires an empty target S3 artifacts prefix.")
        for relative, (ns, name) in sorted(targets.items()):
            if (ns, name) in existing:
                check_empty_claim(cluster, ns, name)
        restore_database(cluster, directory, False, require_fresh=True)
        production_migrations(cluster, image)
        for relative, (ns, name) in sorted(targets.items()):
            if (ns, name) not in existing:
                cluster.kubectl("create", "-f", "-", data=json.dumps(dynamic[relative]).encode(), namespace=ns,
                                 failure="Could not provision a destination computer PVC.")
            restore_claim(cluster, directory / relative, ns, name, desktop=plan.computers.get(relative, {}).get("kind") == "desktop")
        if s3:
            run((*command, "copy", "--immutable", source, remote),
                "Could not restore S3 artifacts.", timeout=TRANSFER_TIMEOUT)
            run((*command, "check", "--download", source, remote),
                "Could not verify restored S3 artifacts.", timeout=TRANSFER_TIMEOUT)
    print("Compose migration complete. Verify the restored data before cutover.")


def image_pins(kustomization):
    entries = kustomization.get("images", [])
    pins = {}
    for entry in entries:
        name = entry["name"].removeprefix("ownbot-")
        if entry["name"] != f"ownbot-{name}" or name not in release.SERVICES:
            continue
        image = f'{entry.get("newName", "")}@{entry.get("digest", "")}'
        if name in pins or entry.get("newTag") or not pinned_image(image):
            raise ProofError("The overlay must contain one digest pin per OwnBot image.")
        pins[name] = image
    if pins.keys() != set(release.SERVICES):
        raise ProofError("The overlay must contain all five OwnBot digest pins.")
    return pins


def write_pins(path, pins):
    if set(pins) != set(release.SERVICES) or not all(pinned_image(image) for image in pins.values()):
        raise ProofError("The update checkpoint has invalid image pins.")
    kustomization = read_json(path)
    image_pins(kustomization)
    for entry in kustomization["images"]:
        service = entry["name"].removeprefix("ownbot-")
        if entry["name"] == f"ownbot-{service}" and service in pins:
            entry["newName"], entry["digest"] = pins[service].split("@")
    write_json(path, kustomization)


def verify_workloads(objects, pins, namespace):
    resources = {(item["kind"], item["metadata"]["name"]): item for item in objects
                 if item["metadata"].get("namespace") == namespace}
    for component, service in WORKLOADS.items():
        deploy = resources.get(("Deployment", f"ownbot-{component}"))
        if deploy is None and component == "model-gateway":
            continue
        containers = deploy["spec"]["template"]["spec"]["containers"] if deploy else ()
        if not any(container["name"] == component and container["image"] == pins[service] for container in containers):
            raise ProofError(f"The overlay or deployment does not use the expected {component} digest.")
    config = resources.get(("ConfigMap", "ownbot-config"), {}).get("data", {})
    if any(config.get(key) != pins[service] for key, service in SANDBOX_IMAGES.items()):
        raise ProofError("The overlay or deployment does not use the expected sandbox image digests.")
    return tuple(component for component in WORKLOADS if ("Deployment", f"ownbot-{component}") in resources)


class Update:
    def __init__(self, cluster, overlay, state):
        self.cluster = cluster
        self.overlay = overlay.resolve()
        self.kustomization = self.overlay / "kustomization.yaml"
        self.state_path = state
        self.target = {"overlay": str(self.overlay), "context": cluster.context, "namespace": cluster.namespace}
        if state.is_file():
            self.state = read_json(state)
            if self.state.get("target") != self.target:
                raise ProofError("The state file belongs to a different overlay or cluster context.")
        else:
            self.state = {"target": self.target, "current": None, "recovery": None}

    def save(self):
        write_json(self.state_path, self.state)

    def preflight(self, pins):
        rendered = self.cluster.kubectl("apply", "--dry-run=server", "-k", str(self.overlay), "-o", "json", cluster_scope=True,
                                        stdout=subprocess.PIPE, failure="The overlay did not pass server dry-run.")
        verify_workloads(kubernetes_objects(rendered), pins, self.cluster.namespace)

    def apply_overlay(self, pins, *, restart_clients):
        self.cluster.kubectl("apply", "-k", str(self.overlay), cluster_scope=True,
                             failure="Could not apply the OwnBot overlay.")
        objects = self.cluster.objects("deployments") + self.cluster.objects("configmap", "ownbot-config")
        components = verify_workloads(objects, pins, self.cluster.namespace)
        if restart_clients:
            # ConfigMap envFrom values change only when a new pod starts.
            self.cluster.kubectl("rollout", "restart", "deployment/ownbot-api", "deployment/ownbot-worker",
                                 failure="Could not restart the sandbox clients with the new image settings.")
        for component in components:
            self.cluster.kubectl("rollout", "status", f"deployment/ownbot-{component}", "--timeout=300s",
                                 timeout=315, failure=f"The {component} rollout did not complete.")

    def rollback(self, *, resume=False):
        recovery = self.state["recovery"]
        if not recovery:
            raise ProofError("No interrupted update is available to roll back.")
        previous = recovery["pins"]
        if resume and recovery["switch"]:
            # The original drain may have expired since the previous invocation.
            self.cluster.recovery_drain(("begin", "--reason", "update", "--wait", "1800",
                                         "--owner", recovery["owner"]), previous["app"], timeout=1860)
        self.cluster.deadline = time.monotonic() + 1800
        try:
            if recovery["switch"]:
                write_pins(self.kustomization, previous)
                self.apply_overlay(previous, restart_clients=recovery["restart_clients"])
                # Persist completion before releasing the drain so cleanup alone can be retried.
                recovery["switch"] = False
                self.save()
        finally:
            self.cluster.deadline = None
            self.cluster.end_drain(recovery["owner"], previous["app"])
        self.state["recovery"] = None
        self.save()
        print("Update recovery complete. Applied database migrations remain in place.")

    def update(self, args):
        if self.state["recovery"]:
            raise ProofError("An interrupted update needs rollback before another update.")
        current = image_pins(read_json(self.kustomization))
        version = args.version or release.latest()
        candidate_version = release.stable_version(version)
        known = self.state["current"]
        if known and current == known["pins"] and candidate_version <= release.stable_version(known["version"]):
            print(f"OwnBot {known['version']} is already at or ahead of {version}.")
            return
        manifest = release.fetch(version)
        release.verify_images(manifest)
        candidate = {service: manifest.image(service) for service in release.SERVICES}
        if candidate == current:
            print(f"The overlay already pins OwnBot {version}.")
            return
        if args.action == "check":
            print(f"OwnBot {version} is available.")
            return

        self.preflight(current)
        objects = self.cluster.objects("deployments") + self.cluster.objects("configmap", "ownbot-config")
        verify_workloads(objects, current, self.cluster.namespace)
        owner = str(uuid4())
        restart_clients = current["app"] == candidate["app"] and any(
            current[service] != candidate[service] for service in SANDBOX_IMAGES.values()
        )
        recovery = {"owner": owner, "pins": current, "switch": False, "backup": None,
                    "restart_clients": restart_clients}
        self.state["recovery"] = recovery
        self.save()
        try:
            self.cluster.drain("begin", "--reason", "update", "--wait", str(args.drain_wait), "--owner", owner,
                               timeout=args.drain_wait + 60)
            self.cluster.deadline = time.monotonic() + TRANSFER_TIMEOUT
            recovery["backup"] = str(backup(self.cluster, args.backup_dir, args.recipients, args.include_workspaces))
            recovery["switch"] = True
            self.save()
            write_pins(self.kustomization, candidate)
            self.preflight(candidate)
            production_migrations(self.cluster, candidate["app"])
            self.apply_overlay(candidate, restart_clients=restart_clients)
        except RUN_ERRORS as error:
            try:
                self.rollback()
            except RUN_ERRORS:
                raise ProofError("Update recovery failed. The checkpoint is retained for rollback.") from None
            detail = f" {error}" if isinstance(error, ProofError) else ""
            raise ProofError(f"The update failed and recovery finished.{detail}") from None
        finally:
            self.cluster.deadline = None
        # Record the completed switch before releasing the drain. An interrupted cleanup
        # must not roll back healthy Deployments after workers have started taking jobs.
        recovery.update(switch=False, pins=candidate)
        self.state["current"] = {"version": version, "pins": candidate}
        self.save()
        try:
            self.cluster.end_drain(owner, candidate["app"])
        except ProofError:
            raise ProofError("The rollout completed, but drain cleanup failed. Run rollback to retry cleanup.") from None
        self.state["recovery"] = None
        self.save()
        print(f"OwnBot updated to {version}.")


def main():
    os.umask(0o077)
    parser = ProofArguments(description=__doc__)
    parser.add_argument("--context", help="kubectl context (default: current context)")
    parser.add_argument("--namespace", default="ownbot")
    parser.add_argument("--sandbox-namespace", default="ownbot-sandboxes")
    parser.add_argument("--deployment", default="ownbot", help="SANDBOX_DEPLOYMENT label for computer PVCs")
    parser.add_argument("--postgres-image", default=POSTGRES_IMAGE, help="digest-pinned Postgres client image")
    parser.add_argument("--overlay", type=Path, help="outer Kustomize overlay directory")
    parser.add_argument("--state", type=Path, help="state file (default: .ownbot-ops/state.json in the overlay)")
    actions = parser.add_subparsers(dest="action", required=True)
    actions.add_parser("rollback")
    actions.add_parser("check").add_argument("version", nargs="?")
    recover = actions.add_parser("restore")
    recover.add_argument("snapshot", type=Path)
    recover.add_argument("--identity", type=Path)
    migrate = actions.add_parser("migrate-from-compose", help="plan or restore a production Compose backup")
    migrate.add_argument("--archive", type=Path, required=True, help="the completed backup.sh snapshot directory")
    migrate.add_argument("--identity", type=Path, help="age identity file for an encrypted snapshot")
    migrate.add_argument("--source-artifact-store", choices=("local", "s3"), required=True)
    migrate.add_argument("--s3-artifacts", type=Path, help="separate backup of the S3 artifacts prefix contents")
    migrate.add_argument("--s3-remote", help="rclone remote name for the target S3 service")
    migrate.add_argument("--rclone-config", type=Path, help="protected rclone config for the S3 destination")
    migrate.add_argument("--restore-caddy", action="store_true")
    migrate.add_argument("--apply", action="store_true", help="write to the quiesced cluster (default is dry run)")
    for action in ("backup", "update", "apply"):
        command = actions.add_parser(action)
        command.add_argument("--backup-dir", type=Path, required=True)
        command.add_argument("--recipients", type=Path, default=os.getenv("OWNBOT_BACKUP_AGE_RECIPIENTS_FILE") or None)
        command.add_argument("--include-workspaces", action="store_true")
        if action != "backup":
            command.add_argument("version", nargs=None if action == "update" else "?")
            command.add_argument("--drain-wait", type=int, default=1800, metavar="SECONDS")

    args = parser.parse_args()
    if any(not re.fullmatch(r"[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?", value)
           for value in (args.namespace, args.sandbox_namespace, args.deployment)):
        raise ProofError("Use DNS labels for namespaces and deployment.")
    if args.namespace == args.sandbox_namespace:
        raise ProofError("Use separate control and sandbox namespaces.")
    if args.action in ("update", "apply") and not 0 <= args.drain_wait <= 999999:
        raise ProofError("Use a drain wait from 0 to 999999 seconds.")
    if args.action in ("update", "apply", "check", "rollback") and not args.overlay:
        raise ProofError("Specify the deployment --overlay directory.")
    cluster = Cluster(args)
    state_home = Path(os.getenv("XDG_STATE_HOME") or Path.home() / ".local/state")
    deployment_key = hashlib.sha256(f"{cluster.context}/{cluster.namespace}".encode()).hexdigest()
    local_state = state_home / "ownbot-k8s" / deployment_key
    state = args.state or (args.overlay / ".ownbot-ops/state.json" if args.overlay else local_state / "state.json")
    if args.action == "migrate-from-compose" and not args.apply:
        migrate_from_compose(cluster, args)
        return
    local_state.mkdir(mode=0o700, parents=True, exist_ok=True)
    state.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (local_state / "operations.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ProofError("Another deployment operation holds the state lock.") from None
        if args.action in ("backup", "restore", "migrate-from-compose"):
            if state.is_file() and read_json(state).get("recovery"):
                raise ProofError("An interrupted update needs rollback before backup or restore.")
            if args.action == "backup":
                backup(cluster, args.backup_dir, args.recipients, args.include_workspaces)
            elif args.action == "restore":
                restore(cluster, args.snapshot, args.identity)
            else:
                migrate_from_compose(cluster, args)
        else:
            updater = Update(cluster, args.overlay, state)
            if args.action == "rollback":
                updater.rollback(resume=True)
            else:
                updater.update(args)


if __name__ == "__main__":
    try:
        execute(main)
    except (KeyError, TypeError, AttributeError, tarfile.TarError):
        sys.exit("Invalid Kubernetes response, operator configuration, or backup archive.")

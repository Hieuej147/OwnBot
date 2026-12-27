"""Operator CLI tests using a local fake kubectl. No cluster is required."""

import contextlib
import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch

import ops


FAKE_KUBECTL = """#!/usr/bin/env python3
import io
import json
import os
from pathlib import Path
import sys
import tarfile

args = sys.argv[1:]
args = args[2:]  # --context fixture
namespace = "ownbot"
if args[0] == "-n":
    namespace = args[1]
    args = args[2:]
fixture = Path(os.environ["OPS_FIXTURE"])
overlay = fixture / "overlay"
live = fixture / "live.json"
request = sys.stdin.buffer.read() if args[:2] == ["create", "-f"] or "-i" in args else b""
job = json.loads(request) if args[:2] == ["create", "-f"] else None
with (fixture / "calls.jsonl").open("a") as log:
    log.write(json.dumps({"args": args, "job": job, "namespace": namespace}) + "\\n")

def pins(path):
    return {image["name"].removeprefix("ownbot-"): image["newName"] + "@" + image["digest"]
            for image in json.loads(path.read_text())["images"]}

def resources(images):
    replicas = 0 if (fixture / "scaled-down").exists() else 1
    deployments = [
        {"kind": "Deployment", "metadata": {"name": "ownbot-" + role, "namespace": namespace},
         "spec": {"replicas": replicas, "template": {"spec": {"containers": [
             {"name": role, "image": images["edge" if role == "edge" else "app"],
              "envFrom": [{"configMapRef": {"name": "ownbot-config"}}],
              "env": [{"name": "SANDBOX_DEPLOYMENT", "value": "production"}] if role == "model-gateway" else [],
              "volumeMounts": [{"name": "artifacts", "mountPath": "/data/artifacts"}]}],
              "volumes": [{"name": "artifacts", "persistentVolumeClaim": {"claimName": "fixture-artifacts"}}]}}},
         "status": {"replicas": replicas}}
        for role in ("api", "worker", "model-gateway", "edge")
    ]
    config = {"kind": "ConfigMap", "metadata": {"namespace": namespace, "name": "ownbot-config"},
              "data": {"KUBERNETES_SANDBOX_COMPUTER_IMAGE": images["agent-computer"],
                       "KUBERNETES_SANDBOX_PROXY_IMAGE": images["egress-proxy"]}}
    settings = fixture / "migration-settings.json"
    if settings.exists():
        config["data"].update(json.loads(settings.read_text()))
    return deployments, config

if args[0] == "apply":
    path = overlay / "kustomization.yaml"
    if "--dry-run=server" in args:
        deployments, config = resources(pins(path))
        print(json.dumps({"kind": "List", "items": deployments + [config]}))
    else:
        live.write_text(path.read_text())
elif args[:2] == ["get", "deployments"]:
    print(json.dumps({"kind": "List", "items": resources(pins(live))[0]}))
elif args[:2] == ["get", "configmap"]:
    print(json.dumps(resources(pins(live))[1]))
elif args[:2] == ["get", "pvc"]:
    data = [{"metadata": {"name": name}}
            for name in ("ownbot-gateway-claude", "ownbot-gateway-codex", "ownbot-gateway-accounts",
                         "ownbot-edge-data", "fixture-artifacts")]
    print(json.dumps({"kind": "List", "items": data if namespace == "ownbot" else []}))
elif args[:2] == ["get", "pods"]:
    items = [{"metadata": {"name": "maintenance-pod"}}] if any(arg.startswith("job-name=") for arg in args) else []
    print(json.dumps({"kind": "List", "items": items}))
elif args[:2] == ["rollout", "status"] and args[2] == "deployment/ownbot-api":
    if (fixture / "fail-rollout").exists() and pins(live)["app"].endswith("2" * 64):
        sys.exit(1)
elif args[0] == "exec":
    remote = args[args.index("--") + 1:]
    if "status" in remote and "apps/server/src/scripts/host-drain.ts" in remote:
        print(json.dumps({"running": 1, "drain": None}))
    elif "pg_dump" in remote:
        print(os.environ["OPS_FIXTURE_DSN"], file=sys.stderr)
        sys.stdout.buffer.write(b"fixture dump")
    elif "psql" in remote:
        print("f" if (fixture / "database-not-empty").exists() else "t")
    elif (fixture / "empty-check").exists() and remote[-1] == (fixture / "empty-check").read_text():
        sys.exit(1)
    elif remote[0] == "tar":
        with tarfile.open(fileobj=sys.stdout.buffer, mode="w|gz") as tar:
            member = tarfile.TarInfo("./fixture")
            member.size = 4
            tar.addfile(member, io.BytesIO(b"data"))
"""


FAKE_BACKUP_DOCKER = """#!/usr/bin/env bash
set -euo pipefail
case "$1 $2" in
  'container ls')
    if [[ "$*" == *label=com.docker.compose.project=* ]]; then printf 'postgres\\n'; fi ;;
  'container inspect') printf 'fixture-image\\n' ;;
  'volume ls')
    for labels in "$OPS_FIXTURE/volume-labels"/*; do
      if grep -Fxq -- "${4#label=}" "$labels"; then basename -- "$labels"; fi
    done ;;
  'volume inspect') cat -- "$OPS_FIXTURE/volume-labels/$5" ;;
  'run --rm')
    while [[ $1 != --mount ]]; do shift; done
    volume=${2#type=volume,src=}
    tar --numeric-owner -C "$OPS_FIXTURE/volume-data/${volume%%,*}" -czf - . ;;
  'compose --project-name')
    case "$*" in
      *' ps -q postgres') printf 'fixture-postgres\\n' ;;
      *' pg_dump '*) printf 'fixture dump' ;;
      *' pg_restore --list') cat >/dev/null ;;
      *) exit 1 ;;
    esac ;;
  *) exit 1 ;;
esac
"""


class OperationsTest(unittest.TestCase):
    MEMBER = "10000000-0000-4000-8000-000000000001"
    BOT = "20000000-0000-4000-8000-000000000002"
    SOURCE_OWNER = "2f937eea2410dcaf485f886da9908bcaff1409cdbc930a04e1eba6359e7ee223"
    WORKSPACE = "ownbot-53c88530d278b146929c42efca21788fc80e87"

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.overlay = self.root / "overlay"
        self.overlay.mkdir()
        self.kustomization = self.overlay / "kustomization.yaml"
        self.backups = self.root / "backups"
        self.state = self.overlay / ".ownbot-ops/state.json"
        self.previous = self.manifest("v0.2.1", "1")
        self.candidate = self.manifest("v0.2.2", "2")
        config = {"apiVersion": "kustomize.config.k8s.io/v1beta1", "kind": "Kustomization",
                  "images": [{"name": f"ownbot-{service}", "newName": self.previous.image(service).split("@")[0],
                              "digest": self.previous.pins[ops.release.KEYS[service]]}
                             for service in ops.release.SERVICES]}
        self.kustomization.write_text(json.dumps(config))
        (self.root / "live.json").write_text(json.dumps(config))

        fake = self.root / "kubectl"
        fake.write_text(FAKE_KUBECTL)
        fake.chmod(0o700)
        self.dsn = "postgresql://fixture:fixture-password@database.invalid/ownbot"
        patches = contextlib.ExitStack()
        self.addCleanup(patches.close)
        patches.enter_context(patch.dict(os.environ, PATH=f"{self.root}{os.pathsep}{os.environ['PATH']}",
                                         OPS_FIXTURE=str(self.root), OPS_FIXTURE_DSN=self.dsn,
                                         XDG_STATE_HOME=str(self.root / "local-state"),
                                         OWNBOT_BACKUP_AGE_RECIPIENTS_FILE=""))
        self.fetch = patches.enter_context(patch.object(ops.release, "fetch", return_value=self.candidate))
        self.verify = patches.enter_context(patch.object(ops.release, "verify_images"))

    @staticmethod
    def manifest(version, digit):
        data = [f"# Release {version}", "# Commit " + "a" * 40, f"OWNBOT_IMAGE_PREFIX={ops.release.PREFIX}"]
        data.extend(f"{key}=sha256:{digit * 64}" for key in ops.release.KEYS.values())
        return ops.release.Manifest.parse("\n".join(data))

    def invoke(self, *args):
        with patch.object(sys, "argv", ["ops.py", "--context", "fixture", "--overlay", str(self.overlay), *args]):
            ops.main()

    def calls(self):
        return [json.loads(line) for line in (self.root / "calls.jsonl").read_text().splitlines()]

    def update(self):
        self.invoke("update", self.candidate.version, "--backup-dir", str(self.backups))

    def test_update_pins_digests_and_runs_maintenance_in_order(self):
        self.update()
        self.fetch.assert_called_once_with(self.candidate.version)
        self.verify.assert_called_once_with(self.candidate)
        self.assertEqual(ops.image_pins(ops.read_json(self.kustomization)),
                         {service: self.candidate.image(service) for service in ops.release.SERVICES})
        calls = [call["args"] for call in self.calls()]
        drain = next(index for index, call in enumerate(calls) if "begin" in call)
        dump = next(index for index, call in enumerate(calls) if "pg_dump" in call)
        archive = max(index for index, call in enumerate(calls) if "tar" in call)
        migration = next(index for index, call in enumerate(calls) if "packages/db/src/migrate-production.ts" in call)
        apply = calls.index(["apply", "-k", str(self.overlay)])
        rollout = max(index for index, call in enumerate(calls) if call[:2] == ["rollout", "status"])
        undrain = next(index for index, call in enumerate(calls) if "end" in call)
        self.assertEqual(sorted([drain, dump, archive, migration, apply, rollout, undrain]),
                         [drain, dump, archive, migration, apply, rollout, undrain])
        self.assertEqual({call[2] for call in calls if call[:2] == ["rollout", "status"]},
                         {f"deployment/ownbot-{name}" for name in ("api", "worker", "model-gateway", "edge")})
        self.assertEqual(ops.read_json(self.state)["current"]["version"], self.candidate.version)
        self.assertIsNone(ops.read_json(self.state)["recovery"])

    def test_failed_rollout_rolls_back_and_releases_the_same_drain(self):
        (self.root / "fail-rollout").touch()
        with self.assertRaisesRegex(ops.ProofError, "api rollout did not complete"):
            self.update()
        for path in (self.kustomization, self.root / "live.json"):
            self.assertEqual(ops.image_pins(ops.read_json(path)),
                             {service: self.previous.image(service) for service in ops.release.SERVICES})
        calls = [call["args"] for call in self.calls()]
        begin = next(call for call in calls if "begin" in call)
        end = next(call for call in calls if "end" in call)
        self.assertEqual(begin[-1], end[-1])
        self.assertEqual(calls.count(["apply", "-k", str(self.overlay)]), 2)
        last_rollout = max(index for index, call in enumerate(calls) if call[:2] == ["rollout", "status"])
        self.assertLess(last_rollout, calls.index(end))
        self.assertIsNone(ops.read_json(self.state)["recovery"])

    def test_backup_reads_secret_only_in_job_and_never_echoes_it(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            self.invoke("backup", "--backup-dir", str(self.backups))
        self.assertNotIn(self.dsn, out.getvalue())
        self.assertNotIn(self.dsn, (self.root / "calls.jsonl").read_text())
        jobs = [call["job"]["spec"]["template"]["spec"] for call in self.calls() if call["job"]]
        self.assertEqual(jobs[0]["containers"][0]["env"], [{"name": "DATABASE_URL", "valueFrom": {
            "secretKeyRef": {"name": "ownbot-secrets", "key": "DATABASE_URL"}}}])
        self.assertTrue(all(not job["automountServiceAccountToken"] for job in jobs))
        self.assertEqual({job["volumes"][0]["persistentVolumeClaim"]["claimName"] for job in jobs[1:]},
                         set(ops.CONTROL_CLAIMS))
        self.assertTrue(all(job["volumes"][0]["persistentVolumeClaim"]["readOnly"] for job in jobs[1:]))
        self.assertTrue(all(job["containers"][0]["volumeMounts"][0]["readOnly"] for job in jobs[1:]))
        self.assertEqual(len(list(self.backups.glob("ownbot-*/SHA256SUMS"))), 1)
        self.assertEqual(len(list(self.backups.glob("ownbot-*/volumes/ownbot--ownbot-gateway-accounts.tgz"))), 1)

    def snapshot(self, unknown=False):
        path = self.root / "snapshot"
        (path / "volumes").mkdir(parents=True)
        (path / ops.DUMP).write_bytes(b"fixture dump")
        files = {ops.DUMP}
        if unknown:
            relative = "volumes/ownbot--unrelated-pvc.tgz"
            (path / relative).write_bytes(b"unknown archive")
            files.add(relative)
        ops.write_checksums(path, files)
        return path

    def assert_no_restore_writes(self):
        self.assertTrue(all(call["args"][0] in {"get", "exec"} for call in self.calls()))
        self.assertFalse(any("pg_restore" in call["args"] for call in self.calls()))

    def test_restore_refuses_running_replicas_without_idle_drain(self):
        with self.assertRaisesRegex(ops.ProofError, "Scale the API and worker to zero"):
            self.invoke("restore", str(self.snapshot()))
        self.assert_no_restore_writes()

    def test_restore_refuses_unknown_pvc_before_writing(self):
        (self.root / "scaled-down").touch()
        with self.assertRaisesRegex(ops.ProofError, "unknown PVC"):
            self.invoke("restore", str(self.snapshot(unknown=True)))
        self.assert_no_restore_writes()

    def test_restore_refuses_checksum_mismatch_before_writing(self):
        (self.root / "scaled-down").touch()
        path = self.snapshot()
        (path / ops.DUMP).write_bytes(b"changed after backup")
        with self.assertRaisesRegex(ops.ProofError, "checksum verification failed"):
            self.invoke("restore", str(path))
        self.assert_no_restore_writes()

    def test_restore_streams_verified_dump_and_archive_to_jobs(self):
        (self.root / "scaled-down").touch()
        path = self.snapshot()
        archive = ops.volume_file("ownbot", "ownbot-gateway-accounts")
        with tarfile.open(path / archive, "w:gz") as tar:
            member = tarfile.TarInfo("./fixture")
            member.size = 4
            tar.addfile(member, io.BytesIO(b"data"))
        ops.write_checksums(path, {ops.DUMP, archive})
        self.invoke("restore", str(path))
        calls = [call["args"] for call in self.calls()]
        db_restore = next(call for call in calls if "--single-transaction" in call)
        pvc_restore = next(call for call in calls if ops.RESTORE_TAR in call)
        self.assertIn("-i", db_restore)
        self.assertIn("-i", pvc_restore)
        self.assertLess(calls.index(db_restore), calls.index(pvc_restore))

    def fixture_executable(self, name, script):
        path = self.root / name
        path.write_text(script)
        path.chmod(0o700)

    def compose_snapshot(self, *, unknown=False, s3=False, encrypted=False):
        source = Path(__file__).resolve().parents[2] / "apps/server/production"
        scripts = self.root / "apps/server/production"
        scripts.mkdir(parents=True)
        (self.root / "infra/compose").mkdir(parents=True)
        for file in ("backup.sh", "backup-policy.sh"):
            shutil.copyfile(source / file, scripts / file)
        labels_dir, data_dir = self.root / "volume-labels", self.root / "volume-data"
        labels_dir.mkdir()
        data_dir.mkdir()

        def volume(name, labels, *, contents=True):
            (labels_dir / name).write_text("".join(f"{key}={value}\n" for key, value in labels.items()))
            data = data_dir / name
            data.mkdir()
            if contents:
                (data / "private-fixture-path").write_text("test content")

        for logical in ("artifacts", "caddy_data", "supervisor_state", "model_gateway_accounts"):
            volume("ownbot-production_" + logical, {"com.docker.compose.project": "ownbot-production",
                   "com.docker.compose.volume": logical}, contents=logical != "supervisor_state" and not (s3 and logical == "artifacts"))
        for provider in ("codex", "claude"):
            volume(f"ownbot-production-provider-home-{provider}", {
                "ownbot.deployment": "production", "ownbot.provider": provider, "ownbot.provider-volume": "home",
                "com.docker.compose.project": "ownbot-production", "com.docker.compose.volume": f"{provider}_owner_credentials",
            })
        for role, kind in (("w", "workspace"), ("b", "browser-profile"), ("cli", "cli-state")):
            suffix = "-codex-gateway" if role == "cli" else ""
            volume(f"ownbot-production-{role}-{self.BOT.replace('-', '')}{suffix}", {
                "ownbot.managed": "true", "ownbot.deployment": "production", "ownbot.kind": kind,
                "ownbot.owner": self.SOURCE_OWNER, "ownbot.bot": self.BOT,
            })
        home_ref = "30000000-0000-4000-8000-000000000003"
        home_digest = hashlib.sha256(f'["personal","production","{home_ref}"]'.encode()).hexdigest()
        member_digest = hashlib.sha256(f'["production","{self.MEMBER}"]'.encode()).hexdigest()
        volume("ownbot-ph-" + home_digest, {
            "ownbot.deployment": "production", "ownbot.provider-volume": "personal-home",
            "ownbot.provider": "codex", "ownbot.provider-owner": member_digest,
            "ownbot.provider-home-ref": home_ref, "ownbot.provider-home-generation": "2",
        })
        if unknown:
            volume("ownbot-production-unrecognized", {"ownbot.deployment": "production"})
        dump = (
            f"COPY public.users (id, email) FROM stdin;\n{self.MEMBER}\tmember@example.test\n\\.\n"
            f"COPY public.bots (id, user_id) FROM stdin;\n{self.BOT}\t{self.MEMBER}\n\\.\n"
            f"COPY public.bot_computers (user_id, bot_id, generation) FROM stdin;\n"
            f"{self.MEMBER}\t{self.BOT}\t4\n\\.\n"
            "COPY public.gateway_provider_accounts (deployment) FROM stdin;\nproduction\n\\.\n"
            "COPY public.artifacts (user_id, storage_key, size_bytes, sha256) FROM stdin;\n\\.\n"
        )
        (self.root / "copy.sql").write_text(dump)
        self.fixture_executable("pg_restore", '#!/usr/bin/env bash\ncat "$OPS_FIXTURE/copy.sql"\n')
        self.fixture_executable("docker", FAKE_BACKUP_DOCKER)
        env = {key: os.environ[key] for key in ("PATH", "OPS_FIXTURE")}
        if encrypted:
            self.fixture_executable("age", """#!/usr/bin/env bash
set -eu
case "$1" in
  --encrypt) if [[ $# == 5 ]]; then cat > "$5"; else cat; fi ;;
  --decrypt) cat "$4" ;;
  *) exit 1 ;;
esac
""")
            recipients = self.root / "recipients"
            recipients.touch()
            env["OWNBOT_BACKUP_AGE_RECIPIENTS_FILE"] = str(recipients)
        result = subprocess.run(["bash", str(scripts / "backup.sh"), str(self.backups)], cwd=self.root,
                                env=env, capture_output=True, text=True, timeout=20)
        self.assertEqual(result.returncode, 0, result.stderr)
        (self.root / "scaled-down").touch()
        (self.root / "migration-settings.json").write_text(json.dumps({
            "ARTIFACT_STORE": "s3" if s3 else "local", "ARTIFACTS_DIR": "/data/artifacts",
            "S3_BUCKET": "fixture-bucket", "SANDBOX_DEPLOYMENT": "production",
            "KUBERNETES_SANDBOX_SCREEN": "true", "KUBERNETES_SANDBOX_STORAGE_CLASS": "fixture-storage",
        }))
        snapshot, = self.backups.glob("ownbot-*")
        return snapshot

    def migrate(self, snapshot, *args, source_store="local"):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.invoke("--deployment", "production", "migrate-from-compose", "--archive", str(snapshot),
                        "--source-artifact-store", source_store, *args)
        return out.getvalue()

    def test_compose_dry_run_maps_volumes_and_reports_skipped_personal_homes(self):
        output = self.migrate(self.compose_snapshot())
        for claim in ("fixture-artifacts", "ownbot-gateway-accounts", "ownbot-gateway-codex", "ownbot-gateway-claude",
                      self.WORKSPACE, self.WORKSPACE + "-desktop"):
            self.assertIn("/" + claim + "\n", output)
        self.assertIn("-> external Postgres", output)
        self.assertIn("Skipped Caddy data", output)
        self.assertIn("Skipped Docker supervisor", output)
        self.assertIn(f"member {self.MEMBER} (codex). Reconnect through gateway sign-in.", output)
        self.assertIn("MODEL_GATEWAY_ACCOUNT_STORE_KEY", output)
        self.assertNotIn("member@example.test", output)
        self.assertNotIn("private-fixture-path", output)
        self.assertTrue(all(call["args"][0] == "get" for call in self.calls()))
        self.assertFalse((self.root / "local-state").exists())

    def test_compose_applies_verified_dump_migrations_and_provider_claims(self):
        self.migrate(self.compose_snapshot(), "--apply", "--restore-caddy")
        calls = self.calls()
        database = next(i for i, call in enumerate(calls) if "--single-transaction" in call["args"])
        migration = next(i for i, call in enumerate(calls) if "packages/db/src/migrate-production.ts" in call["args"])
        archive = next(i for i, call in enumerate(calls) if ops.RESTORE_TAR in call["args"])
        self.assertLess(database, migration)
        self.assertLess(migration, archive)
        self.assertTrue(any("secretKeyRef" in json.dumps(call["job"]) for call in calls))
        pvcs = {call["job"]["metadata"]["name"]: call["job"] for call in calls
                if call["job"] and call["job"]["kind"] == "PersistentVolumeClaim"}
        workspace = pvcs[self.WORKSPACE]
        self.assertEqual(workspace["metadata"], {
            "name": self.WORKSPACE, "namespace": "ownbot-sandboxes",
            "labels": {"ownbot.io/deployment": "production", "ownbot.io/claim-kind": "workspace",
                       "ownbot.io/bot": self.BOT, "ownbot.io/generation": "5"},
            "annotations": {"ownbot.io/home": self.SOURCE_OWNER},
        })
        self.assertEqual(workspace["spec"], {"accessModes": ["ReadWriteOnce"], "storageClassName": "fixture-storage",
                                             "resources": {"requests": {"storage": "10Gi"}}})
        self.assertIn(self.WORKSPACE + "-desktop", pvcs)
        self.assertEqual(len(pvcs), 3)
        mounted = {volume["persistentVolumeClaim"]["claimName"] for call in calls
                   if call["job"] and call["job"]["kind"] == "Job"
                   for volume in call["job"]["spec"]["template"]["spec"].get("volumes", [])}
        self.assertEqual(mounted, set(pvcs) | set(ops.CONTROL_CLAIMS) | {"fixture-artifacts"})
        self.assertFalse(any("ownbot-ph-" in name for name in mounted))
        self.assertNotIn(self.dsn, (self.root / "calls.jsonl").read_text())

    def test_compose_refuses_unknown_volume(self):
        with self.assertRaisesRegex(ops.ProofError, "unsupported volume"):
            self.migrate(self.compose_snapshot(unknown=True), "--apply")
        self.assertTrue(all(call["args"][0] == "get" for call in self.calls()))

    def test_compose_refuses_checksum_mismatch_before_accessing_cluster(self):
        snapshot = self.compose_snapshot()
        (snapshot / "volumes/ownbot-production_artifacts.labels").write_text("tampered\n")
        with self.assertRaisesRegex(ops.ProofError, "checksum verification failed"):
            self.migrate(snapshot, "--apply")
        self.assertFalse((self.root / "calls.jsonl").exists())

    def test_compose_accepts_the_encrypted_backup_layout(self):
        snapshot = self.compose_snapshot(encrypted=True)
        identity = self.root / "identity"
        identity.touch()
        self.assertTrue((snapshot / "snapshot.tar.age").is_file())
        with self.assertRaisesRegex(ops.ProofError, "requires age and a readable --identity"):
            self.migrate(snapshot)
        report = self.migrate(snapshot, "--identity", str(identity))
        self.assertIn(self.WORKSPACE, report)
        self.assertTrue(all(call["args"][0] == "get" for call in self.calls()))

    def test_compose_refuses_a_nonempty_destination_claim_before_postgres_restore(self):
        snapshot = self.compose_snapshot()
        (self.root / "empty-check").write_text(ops.EMPTY_ARCHIVE)
        with self.assertRaisesRegex(ops.ProofError, "empty destination PVCs"):
            self.migrate(snapshot, "--apply")
        self.assertFalse(any("--single-transaction" in call["args"] for call in self.calls()))

    def test_compose_refuses_nonempty_postgres(self):
        snapshot = self.compose_snapshot()
        (self.root / "database-not-empty").touch()
        with self.assertRaisesRegex(ops.ProofError, "empty destination Postgres"):
            self.migrate(snapshot, "--apply")
        self.assertFalse(any("--single-transaction" in call["args"] for call in self.calls()))

    def test_compose_refuses_mismatched_artifact_storage(self):
        with self.assertRaisesRegex(ops.ProofError, "must match the Compose artifact storage kind"):
            self.migrate(self.compose_snapshot(s3=True), "--apply")
        self.assertTrue(all(call["args"][0] == "get" for call in self.calls()))

    def test_compose_restores_separate_s3_artifacts_to_the_configured_bucket(self):
        snapshot = self.compose_snapshot(s3=True)
        source = self.root / "object-backup"
        key = "40000000-0000-4000-8000-000000000004"
        (source / self.MEMBER).mkdir(parents=True)
        (source / self.MEMBER / key).write_bytes(b"object")
        metadata = self.root / "copy.sql"
        checksum = hashlib.sha256(b"object").hexdigest()
        metadata.write_text(metadata.read_text()[:-3] + f"{self.MEMBER}\t{key}\t6\t{checksum}\n\\.\n")
        self.fixture_executable("rclone", '#!/usr/bin/env bash\nprintf "%s\\n" "$*" >> "$OPS_FIXTURE/rclone-calls"\n')
        args = ("--s3-artifacts", str(source), "--s3-remote", "destination")
        self.migrate(snapshot, *args, source_store="s3")
        self.assertFalse((self.root / "rclone-calls").exists())
        self.migrate(snapshot, "--apply", *args, source_store="s3")
        self.assertEqual((self.root / "rclone-calls").read_text().splitlines(), [
            "lsf --max-depth 1 destination:fixture-bucket/artifacts",
            f"copy --immutable {source} destination:fixture-bucket/artifacts",
            f"check --download {source} destination:fixture-bucket/artifacts",
        ])


class BaseManifestTest(unittest.TestCase):
    def test_each_updated_workload_has_its_named_container_in_the_base(self):
        here = Path(__file__).resolve().parent
        manifests = "\n".join((here / name).read_text() for name in ("workloads.yaml", "edge.yaml"))
        for component in ops.WORKLOADS:
            self.assertIn(f"name: ownbot-{component}\n", manifests)
            self.assertIn(f"- name: {component}\n", manifests)


if __name__ == "__main__":
    unittest.main()

"""Operator CLI tests using a local fake kubectl. No cluster is required."""

import contextlib
import io
import json
import os
from pathlib import Path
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
    log.write(json.dumps({"args": args, "job": job}) + "\\n")

def pins(path):
    return {image["name"].removeprefix("ownbot-"): image["newName"] + "@" + image["digest"]
            for image in json.loads(path.read_text())["images"]}

def resources(images):
    replicas = 0 if (fixture / "scaled-down").exists() else 1
    deployments = [
        {"kind": "Deployment", "metadata": {"name": "ownbot-" + role, "namespace": namespace},
         "spec": {"replicas": replicas, "template": {"spec": {"containers": [
             {"name": role, "image": images["edge" if role == "edge" else "app"]}]}}},
         "status": {"replicas": replicas}}
        for role in ("api", "worker", "model-gateway", "edge")
    ]
    config = {"kind": "ConfigMap", "metadata": {"namespace": namespace, "name": "ownbot-config"},
              "data": {"KUBERNETES_SANDBOX_COMPUTER_IMAGE": images["agent-computer"],
                       "KUBERNETES_SANDBOX_PROXY_IMAGE": images["egress-proxy"]}}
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
            for name in ("ownbot-gateway-claude", "ownbot-gateway-codex", "ownbot-gateway-accounts", "ownbot-edge-data")]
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
    elif remote[0] == "tar":
        with tarfile.open(fileobj=sys.stdout.buffer, mode="w|gz") as tar:
            member = tarfile.TarInfo("./fixture")
            member.size = 4
            tar.addfile(member, io.BytesIO(b"data"))
"""


class OperationsTest(unittest.TestCase):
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


class BaseManifestTest(unittest.TestCase):
    def test_each_updated_workload_has_its_named_container_in_the_base(self):
        here = Path(__file__).resolve().parent
        manifests = "\n".join((here / name).read_text() for name in ("workloads.yaml", "edge.yaml"))
        for component in ops.WORKLOADS:
            self.assertIn(f"name: ownbot-{component}\n", manifests)
            self.assertIn(f"- name: {component}\n", manifests)


if __name__ == "__main__":
    unittest.main()

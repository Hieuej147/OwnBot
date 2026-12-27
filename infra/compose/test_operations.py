"""Exercise the backup, health and notification entry points without a Docker daemon."""

import configparser
import fcntl
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time
import unittest

from restore import ProofError, Snapshot, target_volumes


HERE = Path(__file__).resolve().parent


class OperationsTest(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory(prefix=".ops-test-", dir=HERE)
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)
        self.compose = self.root / "infra/compose"
        self.compose.mkdir(parents=True)
        self.scripts = self.root / "apps/server/production"
        self.scripts.mkdir(parents=True)
        for file in ("health-check.py", "deployment.py"):
            shutil.copy(HERE / file, self.compose)
        for file in ("backup.sh", "backup-policy.sh"):
            shutil.copy(HERE.parents[1] / "apps/server/production" / file, self.scripts)
        self.backups = self.root / "backups"
        self.backups.mkdir()
        self.volume_labels = self.root / "volume-labels"
        self.volume_labels.mkdir()
        self.env = {
            "PATH": f"{self.root}:{os.environ['PATH']}",
            "OWNBOT_BACKUP_DIR": str(self.backups),
            "TEST_NOTIFY_ARGS": str(self.root / "notify-args"),
            "TEST_VOLUME_LABELS": str(self.volume_labels),
        }

    def executable(self, name, script):
        path = self.root / name
        path.write_text("#!/usr/bin/env bash\nset -eu\n" + script, encoding="utf-8")
        path.chmod(0o700)
        return path

    def run_script(self, *args):
        return subprocess.run(args, env=self.env, cwd=self.root, capture_output=True, text=True, timeout=15)

    def health(self):
        self.executable("curl", """
[[ "$*" == *'--resolve bot.example.test:443:127.0.0.1'* ]]
printf %s "${TEST_HTTP_STATUS:-200}"
""")
        self.executable("docker", """
[[ "$1 $2" == '--host unix:///var/run/docker.sock' ]]
shift 2
case "$2" in
  ls)
    [[ "${TEST_DOCKER_DOWN:-}" != 1 ]] || { echo 'synthetic secret' >&2; exit 1; }
    cat <<EOF
postgres|False|abcdef000001|running|Up (healthy)
api|False|abcdef000002|running|Up (healthy)
worker|False|abcdef000003|running|Up (${TEST_WORKER_STATUS:-healthy})
worker|True|abcdef000004|running|Up (healthy)
caddy|False|abcdef000005|running|Up
EOF
    if [[ "${TEST_SUPERVISOR_DOWN:-}" == 1 ]]; then
      echo 'supervisor|False|abcdef000006|exited|Exited'
    fi ;;
  inspect) printf 'OWNBOT_HOST=bot.example.test\n' ;;
  *) exit 95 ;;
esac
""")
        return self.run_script("python3", "-B", self.compose / "health-check.py")

    def snapshot(self):
        snapshot = self.backups / "ownbot-20260101T010203Z-a1234567"
        snapshot.mkdir()
        for name in ("SHA256SUMS", "postgres.dump"):
            (snapshot / name).touch()
        return snapshot

    def test_health_requires_a_recent_success_marker(self):
        snapshot = self.snapshot()
        marker = snapshot / ".complete"
        self.env["OWNBOT_BACKUP_MAX_AGE_HOURS"] = "12"
        incomplete = self.health()
        self.assertEqual(incomplete.returncode, 1)
        self.assertIn("No successful OwnBot backup completed within 12 hours", incomplete.stderr)
        marker.touch()
        old = time.time() - 13 * 3600
        os.utime(marker, (old, old))
        self.assertEqual(self.health().returncode, 1)
        os.utime(marker)
        fresh = self.health()
        self.assertEqual(fresh.returncode, 0, fresh.stderr)
        marker.unlink()
        marker.symlink_to(snapshot / "SHA256SUMS")
        self.assertEqual(self.health().returncode, 1)

    def test_health_reports_failed_containers_and_https_without_raw_diagnostics(self):
        (self.snapshot() / ".complete").touch()
        self.env.update(TEST_WORKER_STATUS="unhealthy", TEST_SUPERVISOR_DOWN="1", TEST_HTTP_STATUS="503")
        failed = self.health()
        self.assertEqual(failed.returncode, 1)
        self.assertIn("worker has missing or unhealthy replicas", failed.stderr)
        self.assertIn("supervisor has missing or unhealthy replicas", failed.stderr)
        self.assertIn("HTTPS health through Caddy failed", failed.stderr)
        self.env["TEST_DOCKER_DOWN"] = "1"
        unavailable = self.health()
        self.assertEqual(unavailable.returncode, 1)
        self.assertIn("Could not inspect OwnBot production containers", unavailable.stderr)
        self.assertNotIn("synthetic secret", unavailable.stderr)

    def test_health_skips_container_probes_during_a_backup_but_checks_freshness(self):
        self.env["TEST_DOCKER_DOWN"] = "1"
        with (self.compose / ".env.backup.lock").open("w", encoding="utf-8") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            failed = self.health()
            self.assertEqual(failed.returncode, 1)
            self.assertIn("No successful OwnBot backup", failed.stderr)
            self.assertNotIn("containers", failed.stderr)

    def test_alert_logs_without_a_hook_and_passes_fixed_arguments_to_an_executable(self):
        script = HERE.parent / "systemd/notify.sh"
        logged = self.run_script("bash", script, "ownbot-health.service")
        self.assertEqual(logged.returncode, 0, logged.stderr)
        self.assertIn("journalctl -u ownbot-health.service", logged.stderr)
        self.env["OWNBOT_ALERT_COMMAND"] = str(self.executable(
            "test notify", 'printf "%s\\n" "$@" > "$TEST_NOTIFY_ARGS"\necho synthetic-secret\n'
        ))
        notified = self.run_script("bash", script, "ownbot-backup.service")
        self.assertEqual(notified.returncode, 0, notified.stderr)
        self.assertNotIn("synthetic-secret", notified.stdout + notified.stderr)
        unit, message = (self.root / "notify-args").read_text().splitlines()
        self.assertEqual(unit, "ownbot-backup.service")
        self.assertIn("journalctl -u ownbot-backup.service", message)
        self.env["OWNBOT_ALERT_COMMAND"] = str(self.root / "missing")
        failure = self.run_script("bash", script, "ownbot-backup.service")
        self.assertEqual(failure.returncode, 1)
        self.assertIn("OWNBOT_ALERT_COMMAND", failure.stderr)

    def test_systemd_wires_both_failures_to_the_same_alert_template(self):
        def unit(name):
            config = configparser.ConfigParser(interpolation=None)
            config.read(HERE.parent / "systemd" / name)
            return config

        for name in ("backup", "health"):
            service = unit(f"ownbot-{name}.service")
            self.assertEqual(service["Unit"]["OnFailure"], "ownbot-alert@%n.service")
        self.assertEqual(unit("ownbot-alert@.service")["Service"]["ExecStart"],
                         "/usr/bin/bash /srv/ownbot/infra/systemd/notify.sh %i")

    def backup(self, *options):
        self.executable("docker", """
case "$1 $2" in
  'container ls')
    if [[ "$*" == *'label=com.docker.compose.project='* ]]; then
      printf 'postgres\n'
      if [[ "${TEST_GARAGE_RUNNING:-}" == 1 ]]; then printf 'garage\n'; fi
      if [[ "${TEST_PITR_RUNNING:-}" == 1 ]]; then printf 'pitr\n'; fi
      if [[ "${TEST_QUIESCE:-}" == 1 && ! -f "$TEST_BACKUP_TRACE.stopped" ]]; then printf 'api\nworker\n'; fi
      if [[ "${TEST_REPLICAS:-}" == 1 && ! -f "$TEST_BACKUP_TRACE.stopped" ]]; then printf 'api\nworker\napi\n'; fi
    fi ;;
  'container inspect') printf 'archive-image\n' ;;
  'volume ls')
    for labels in "$TEST_VOLUME_LABELS"/*; do
      if [[ -f "$labels" ]] && grep -Fxq -- "${4#label=}" "$labels"; then
        basename -- "$labels"
      fi
    done ;;
  'volume inspect') cat -- "$TEST_VOLUME_LABELS/$5" ;;
  'run --rm') tar -czf - -T /dev/null ;;
  'compose --project-name')
    case "$*" in
      *'/host-drain.ts begin '*'--reason backup --wait 1800')
        printf 'begin\n' >> "$TEST_BACKUP_TRACE"
        printf 'Running runs: 2\n'
        exit "${TEST_DRAIN_RESULT:-0}" ;;
      *'/host-drain.ts status') printf '{"running":2,"drain":{"reason":"backup"}}\n' ;;
      *'/host-drain.ts end --owner '*) printf 'end\n' >> "$TEST_BACKUP_TRACE" ;;
      *' stop api worker') touch "$TEST_BACKUP_TRACE.stopped"; printf 'stop\n' >> "$TEST_BACKUP_TRACE" ;;
      *' start --wait --wait-timeout 240 api worker') printf 'start\n' >> "$TEST_BACKUP_TRACE" ;;
      *' ps -q postgres') printf 'postgres-id\n' ;;
      *' pg_dump '*)
        if [[ "${TEST_QUIESCE:-}" == 1 ]]; then printf 'dump\n' >> "$TEST_BACKUP_TRACE"; fi
        [[ "$*" == *'--exclude-table-data=public.host_drain' ]]
        [[ "${TEST_DUMP_FAILED:-}" != 1 ]] || { echo 'synthetic secret' >&2; exit 1; }
        printf 'synthetic dump\n' ;;
      *' pg_restore --list') grep -q 'synthetic dump' ;;
      *) exit 94 ;;
    esac ;;
  *) exit 95 ;;
esac
""")
        return self.run_script("bash", self.scripts / "backup.sh", *options)

    def backup_volume(self, name, labels):
        (self.volume_labels / name).write_text(
            "".join(f"{key}={value}\n" for key, value in labels.items()), encoding="utf-8")

    def volume_snapshot(self):
        result = self.backup()
        self.assertEqual(result.returncode, 0, result.stderr)
        snapshot, = self.backups.glob("ownbot-*")
        return Snapshot(snapshot, None).verify()

    def test_backup_and_restore_personal_provider_home(self):
        ref = "c8a8d6ac-2b3d-4df0-bfe0-371c5d1d4e20"
        scope = json.dumps(["personal", "production", ref], separators=(",", ":"))
        name = f"ownbot-ph-{hashlib.sha256(scope.encode()).hexdigest()}"
        labels = {
            "ownbot.deployment": "production",
            "ownbot.provider": "codex",
            "ownbot.provider-volume": "personal-home",
            "ownbot.provider-owner": "a" * 64,
            "ownbot.provider-home-generation": "2",
            "ownbot.provider-home-ref": ref,
        }
        self.backup_volume(name, labels)
        self.backup_volume("ownbot-ph-" + "b" * 64, {**labels, "ownbot.provider-volume": "home"})
        self.backup_volume("ownbot-ph-" + "c" * 64, {
            **labels, "ownbot.deployment": "other", "com.docker.compose.project": "ownbot-production",
        })

        expected, archived = self.volume_snapshot()
        prefix = f"volumes/{name}"
        self.assertEqual(set(expected), {"postgres.dump", prefix + ".tgz", prefix + ".labels"})
        self.assertEqual(target_volumes("recovery", archived), {prefix + ".tgz": (name, labels)})

        for old, new in ((b"=production", b"=other"), (b"=personal-home", b"=home"),
                         (ref.encode(), b"5776a273-5c78-4c85-b878-b12d15639600"), (b"generation=2", b"generation=0")):
            with self.subTest(label=new), self.assertRaises(ProofError):
                target_volumes("recovery", {prefix: archived[prefix].replace(old, new)})

    def test_restore_preserves_compose_owner_provider_home_labels(self):
        name = "ownbot-production-provider-home-codex"
        labels = {
            "ownbot.deployment": "production",
            "ownbot.provider": "codex",
            "ownbot.provider-volume": "home",
            "com.docker.compose.project": "ownbot-production",
            "com.docker.compose.volume": "codex_owner_credentials",
            "com.docker.compose.version": "2.39.4",
            "com.docker.compose.config-hash": "a" * 64,
        }
        self.backup_volume(name, labels)

        _, archived = self.volume_snapshot()
        prefix = f"volumes/{name}"
        self.assertEqual(target_volumes("recovery", archived), {prefix + ".tgz": (name, labels)})

        for old, new in ((b"=production", b"=other"), (b"provider=codex", b"provider=claude"),
                         (b"volume=home", b"volume=runtime"), (b"project=ownbot-production", b"project=other"),
                         (b"codex_owner_credentials", b"claude_owner_credentials")):
            with self.subTest(label=new), self.assertRaises(ProofError):
                target_volumes("recovery", {prefix: archived[prefix].replace(old, new)})
        with self.assertRaises(ProofError):
            target_volumes("recovery", {"volumes/ownbot-production-provider-runtime-codex": archived[prefix]})

    def test_backup_and_restore_gateway_account_store(self):
        name = "ownbot-production_model_gateway_accounts"
        labels = {
            "com.docker.compose.project": "ownbot-production",
            "com.docker.compose.volume": "model_gateway_accounts",
            "com.docker.compose.config-hash": "a" * 64,
        }
        self.backup_volume(name, labels)

        expected, archived = self.volume_snapshot()
        prefix = f"volumes/{name}"
        self.assertIn(prefix + ".tgz", expected)
        self.assertEqual(target_volumes("recovery", archived), {
            prefix + ".tgz": ("recovery_model_gateway_accounts", {
                "com.docker.compose.project": "recovery",
                "com.docker.compose.volume": "model_gateway_accounts",
            }),
        })

    def test_quiesced_backup_times_out_then_stops_and_restarts_before_ending_its_drain(self):
        trace = self.root / "backup-trace"
        self.env.update(TEST_QUIESCE="1", TEST_BACKUP_TRACE=str(trace), TEST_DRAIN_RESULT="3")
        result = self.backup("--quiesce")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("Interrupting 2 running run(s) for backup", result.stdout)
        self.assertEqual(trace.read_text().splitlines(), ["begin", "stop", "dump", "start", "end"])

    def test_quiesced_backup_clears_its_drain_after_dump_failure(self):
        trace = self.root / "backup-trace"
        self.env.update(TEST_QUIESCE="1", TEST_BACKUP_TRACE=str(trace), TEST_DUMP_FAILED="1")
        result = self.backup("--quiesce")
        self.assertEqual(result.returncode, 1)
        self.assertEqual(trace.read_text().splitlines(), ["begin", "stop", "dump", "start", "end"])

    def test_pre_update_backup_keeps_the_update_drain(self):
        trace = self.root / "backup-trace"
        self.env.update(TEST_QUIESCE="1", TEST_BACKUP_TRACE=str(trace), OWNBOT_PRE_UPDATE_BACKUP="1")
        result = self.backup("--quiesce")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(trace.read_text().splitlines(), ["stop", "dump", "start"])

    def test_quiesced_backup_leaves_wal_archiving_running(self):
        trace = self.root / "backup-trace"
        self.env.update(TEST_QUIESCE="1", TEST_BACKUP_TRACE=str(trace), TEST_PITR_RUNNING="1")
        result = self.backup("--quiesce")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(trace.read_text().splitlines(), ["begin", "stop", "dump", "start", "end"])

    def test_quiesced_backup_stops_each_replicated_service_once(self):
        trace = self.root / "backup-trace"
        self.env.update(TEST_QUIESCE="1", TEST_REPLICAS="1", TEST_BACKUP_TRACE=str(trace))
        result = self.backup("--quiesce")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(trace.read_text().splitlines(), ["begin", "stop", "dump", "start", "end"])

    def test_quiesced_backup_can_leave_garage_running_as_the_backup_target(self):
        trace = self.root / "backup-trace"
        self.env.update(TEST_QUIESCE="1", TEST_BACKUP_TRACE=str(trace), TEST_GARAGE_RUNNING="1")
        result = self.backup("--quiesce")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(trace.read_text().splitlines(), ["begin", "stop", "dump", "start", "end"])

    def test_backup_marks_success_and_reports_dump_failure_without_leaking_diagnostics(self):
        self.env["TEST_DUMP_FAILED"] = "1"
        failed = self.backup()
        self.assertEqual(failed.returncode, 1)
        self.assertIn("backup failed during Postgres dump", failed.stderr)
        self.assertNotIn("synthetic secret", failed.stderr)
        self.assertEqual(list(self.backups.glob("ownbot-*")), [])
        self.env["TEST_DUMP_FAILED"] = "0"
        complete = self.backup()
        self.assertEqual(complete.returncode, 0, complete.stderr)
        self.assertEqual(len(list(self.backups.glob("ownbot-*/.complete"))), 1)

    def test_offsite_failure_leaves_local_snapshot_without_a_success_marker(self):
        self.executable("rclone", "exit 1\n")
        self.executable("age", """
while (( $# )); do
  if [[ "$1" == --output ]]; then cat > "$2"; exit; fi
  shift
done
cat
""")
        config = self.root / "test-config"
        config.touch()
        self.env.update(OWNBOT_BACKUP_AGE_RECIPIENTS_FILE=str(config), OWNBOT_BACKUP_RCLONE_CONFIG=str(config),
                        OWNBOT_BACKUP_REMOTE="offsite:ownbot/test")
        failure = self.backup()
        self.assertEqual(failure.returncode, 1)
        self.assertIn("backup failed during offsite upload and verification", failure.stderr)
        self.assertEqual(len(list(self.backups.glob("ownbot-*/snapshot.tar.age"))), 1)
        self.assertEqual(list(self.backups.glob("ownbot-*/.complete")), [])

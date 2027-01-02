"""Validate cloud-init and exercise the host updater without a registry or Docker daemon."""

import configparser
from hashlib import sha256
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from contextlib import nullcontext, redirect_stderr, redirect_stdout
from unittest.mock import Mock, patch

import yaml

from deployment import HERE, ProofError

UPDATER = HERE.parent / "updater"
sys.path.insert(0, str(UPDATER))
import release
import update


def manifest(version, commit_character):
    values = {"OWNBOT_IMAGE_PREFIX": release.PREFIX}
    for service, key in release.KEYS.items():
        values[key] = f"sha256:{sha256((service + commit_character).encode()).hexdigest()}"
    text = f"# Release {version}\n# Commit {commit_character * 40}\n"
    return release.Manifest.parse(text + "".join(f"{key}={value}\n" for key, value in values.items()))


class CloudInitTests(unittest.TestCase):
    def test_cloud_init_schema_and_embedded_bash(self):
        source = (HERE.parent / "cloud-init/user-data.yaml").read_text()
        self.assertTrue(source.startswith("#cloud-config\n"))
        config = yaml.safe_load(source)
        self.assertEqual(set(config), {"write_files", "runcmd"})
        self.assertEqual(len(config["write_files"]), 1)
        entry = config["write_files"][0]
        self.assertEqual(entry["permissions"], "0755")
        self.assertEqual(entry["owner"], "root:root")
        self.assertEqual(config["runcmd"], [[entry["path"], "bot.example.com", "owner@example.com", "v0.0.0"]])
        script = entry["content"]
        checked = subprocess.run(["bash", "-n"], input=script, capture_output=True, text=True, check=False)
        self.assertEqual(checked.returncode, 0, checked.stderr)
        self.assertEqual([line.strip() for line in script.splitlines() if "ufw allow" in line],
                         ["ufw allow 22/tcp", "ufw allow 80/tcp", "ufw allow 443/tcp"])
        self.assertIn("9DC858229FC7DD38854AE2D88D81803C0EBFCD88", script)
        self.assertLess(script.index('[[ "$actual" == "$fingerprint" ]]'), script.index("apt-get install -y --no-install-recommends docker-ce"))
        self.assertNotIn("set -x", script)

    def test_timer_calls_scheduled_mode_as_the_service_user(self):
        units = configparser.ConfigParser(interpolation=None)
        units.read([UPDATER / "ownbot-update.service", UPDATER / "ownbot-update.timer"])
        self.assertEqual(units["Service"]["User"], "ownbot")
        self.assertEqual(units["Service"]["EnvironmentFile"], "/etc/ownbot/backup.env")
        self.assertTrue(units["Service"]["ExecStart"].endswith("update.py scheduled"))
        self.assertEqual(units["Unit"]["OnFailure"], "ownbot-alert@%n.service")
        self.assertEqual(units["Timer"]["Persistent"], "true")


class ReleaseTests(unittest.TestCase):
    def test_updater_preserves_gateway_account_store_key(self):
        key = "MODEL_GATEWAY_ACCOUNT_STORE_KEY=" + "1" * 64 + "\n"
        old = key + manifest("v1.2.3", "a").text
        candidate = manifest("v1.2.4", "b")
        updated = update.replace_pins(old, candidate)
        self.assertEqual([line for line in updated.splitlines(keepends=True)
                          if line.startswith("MODEL_GATEWAY_ACCOUNT_STORE_KEY=")], [key])
        self.assertIn(f"OWNBOT_APP_DIGEST={candidate.pins['OWNBOT_APP_DIGEST']}", updated)

    def test_manifest_rejects_injection_wrong_release_and_partial_pins(self):
        valid = manifest("v1.2.3", "a")
        self.assertEqual(release.Manifest.parse(valid.text, "v1.2.3"), valid)
        for unsafe in (
            valid.text + "OWNBOT_APP_DIGEST=duplicate\n", valid.text.rsplit("OWNBOT_EGRESS_PROXY_DIGEST", 1)[0],
            valid.text.replace(release.PREFIX, "ghcr.io/someone/else"), valid.text.replace("sha256:", "$(echo):", 1),
        ):
            with self.subTest(unsafe=unsafe), self.assertRaises(ProofError):
                release.Manifest.parse(unsafe)
        with self.assertRaises(ProofError):
            release.Manifest.parse(valid.text, "v1.2.4")

    def test_latest_selects_highest_stable_release_with_an_uploaded_manifest(self):
        def row(tag, *, attached=True, draft=False, prerelease=False):
            return {"tag_name": tag, "assets": [{"name": release.ASSET, "state": "uploaded"}] if attached else [],
                    "draft": draft, "prerelease": prerelease}

        first_page = [row("v1.9.0")] * 96 + [
            row("v9.0.0", attached=False), row("v8.0.0", draft=True),
            row("v7.0.0", prerelease=True), row("v6.0.0-rc1")]
        with patch.object(release, "download", side_effect=[json.dumps(first_page), json.dumps([row("v1.10.0")])]):
            self.assertEqual(release.latest(), "v1.10.0")

    def test_verifies_every_image_reference_against_registry_index_bytes(self):
        media_type = "application/vnd.oci.image.index.v1+json"
        indexes = {
            service: json.dumps({
                "schemaVersion": 2,
                "mediaType": media_type,
                "manifests": [{
                    "mediaType": "application/vnd.oci.image.manifest.v1+json",
                    "digest": f"sha256:{sha256(f'{service}-{arch}'.encode()).hexdigest()}",
                    "size": 512,
                    "platform": {"os": "linux", "architecture": arch},
                } for arch in ("amd64", "arm64")],
            }).encode()
            for service in release.SERVICES
        }
        text = f"# Release v1.2.3\n# Commit {'a' * 40}\nOWNBOT_IMAGE_PREFIX={release.PREFIX}\n"
        selected = release.Manifest.parse(text + "".join(
            f"{key}=sha256:{sha256(indexes[service]).hexdigest()}\n" for service, key in release.KEYS.items()))

        def response(path, headers, _limit):
            if path.startswith("/token?"):
                return b'{"token":"fixture-token"}'
            self.assertEqual(headers["Authorization"], "Bearer fixture-token")
            self.assertIn(media_type, headers["Accept"])
            package = path.split("/manifests/")[0]
            return next(data for service, data in indexes.items() if package.endswith(f"-{service}"))

        with patch.object(release, "registry_get", side_effect=response) as request:
            release.verify_images(selected)
        self.assertEqual(request.call_count, 3 * len(release.SERVICES))
        for service in release.SERVICES:
            package = f"/v2/{release.REPO.lower()}-{service}/manifests"
            for reference in (selected.version, selected.pins[release.KEYS[service]]):
                self.assertIn(f"{package}/{reference}", [call.args[0] for call in request.call_args_list])
        with patch.object(release, "registry_get", side_effect=[b'{"token":"fixture-token"}', b"wrong digest"]):
            with self.assertRaisesRegex(ProofError, "Could not verify the app image"):
                release.verify_images(selected)


class UpdateTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory(dir=HERE)
        self.addCleanup(scratch.cleanup)
        root = Path(scratch.name)
        self.old = manifest("v1.9.0", "a")
        self.new = manifest("v1.10.0", "b")
        self.env = root / ".env"
        self.manifest_path = root / release.ASSET
        self.recovery = root / "data/rollback"
        self.previous_env = "BETTER_AUTH_SECRET=synthetic-private-value\nOWNBOT_APP_DIGEST=" + self.old.pins["OWNBOT_APP_DIGEST"] + "\n"
        self.env.write_text(self.previous_env)
        self.manifest_path.write_text(self.old.text)
        paths = patch.multiple(update, ENV=self.env, MANIFEST=self.manifest_path,
                               RECOVERY=self.recovery, BACKUP_LOCK=root / ".lock")
        paths.start()
        self.addCleanup(paths.stop)

    def test_only_a_newer_semver_triggers_an_update(self):
        for target in ("v1.9.0", "v1.8.99"):
            with self.subTest(target=target), patch.object(release, "fetch") as fetch:
                update.update("apply", target)
                fetch.assert_not_called()
        with patch.object(release, "fetch", return_value=self.new), patch.object(release, "verify_images") as verify:
            with patch.object(update, "apply") as apply:
                update.update("apply", "v1.10.0")
                verify.assert_called_once_with(self.new)
                apply.assert_called_once_with(self.old, self.new, now=False, scheduled=False)

    def test_failed_image_verification_never_attempts_backup_or_apply(self):
        with patch.object(release, "fetch", return_value=self.new), patch.object(
                release, "verify_images", side_effect=ProofError("Bad digest")), patch.object(update, "apply") as apply:
            with self.assertRaisesRegex(ProofError, "Bad digest"):
                update.update("apply", self.new.version)
            apply.assert_not_called()
        self.assertEqual(self.manifest_path.read_text(), self.old.text)

    def test_schedule_notifies_by_default_and_requires_an_explicit_auto_apply_value(self):
        with patch.object(release, "latest", return_value=self.new.version), patch.object(
                release, "fetch", return_value=self.new), patch.object(release, "verify_images"):
            with patch.object(update, "command") as command, patch.object(update, "apply") as apply:
                with patch.dict(update.os.environ, {}, clear=True):
                    update.update("scheduled", None)
                apply.assert_not_called()
                self.assertEqual(command.call_args.args[0][-2:], ("ownbot-update.service", self.new.version))
                command.reset_mock()
                with patch.dict(update.os.environ, {"OWNBOT_UPDATE_AUTO_APPLY": "1"}):
                    update.update("scheduled", None)
                apply.assert_called_once_with(self.old, self.new, now=False, scheduled=True)
                command.assert_not_called()

    def run_apply(self, *, fail_smoke=False, fail_backup=False, fail_rollback=False, drain=(0,),
                  now=False, scheduled=False, tty=False, answers=(), rolling_update=False):
        events = []
        results = iter(drain)
        drain_owner = None

        def git(*args):
            if args[0] == "rev-parse":
                return self.old.commit
            if args[0] == "switch":
                events.append(("switch", args[-1]))
            return ""

        def command(args, *_options, **_kwargs):
            if args[-1] == "--quiesce":
                self.assertEqual(_kwargs["env"]["OWNBOT_PRE_UPDATE_BACKUP"], "1")
                events.append(("backup",))
                if fail_backup:
                    raise ProofError("Pre-update backup failed.")
            elif "--live" in args:
                events.append(("smoke",))
                if fail_smoke and (events.count(("smoke",)) == 1 or fail_rollback):
                    raise ProofError("Live production smoke check failed.")

        def drain_command(_target, mode, action, flag, owner, *args, **_options):
            nonlocal drain_owner
            self.assertEqual(flag, "--owner")
            if action == "begin":
                self.assertEqual(mode, ("exec", "-T"))
                self.assertEqual(args[:3], ("--reason", "update", "--wait"))
                drain_owner = drain_owner or owner
                self.assertEqual(owner, drain_owner)
                events.append(("drain", int(args[3])))
                result = next(results)
                if isinstance(result, BaseException):
                    raise result
                return result
            self.assertEqual(action, "end")
            self.assertEqual(owner, drain_owner)
            events.append(("end",))
            return 0

        def rolling_switch(*_args, rolling_from=None, **_kwargs):
            self.assertIsNotNone(rolling_from)
            events.append(("rolling switch",))

        target = Mock()
        target.run.side_effect = lambda *args, **_kwargs: events.append(args)
        switch = patch.object(update, "switch_release", Mock(side_effect=rolling_switch)) if rolling_update else nullcontext()
        with patch.multiple(update.rolling, supports_rolling=Mock(return_value=rolling_update), preflight=Mock()), switch, \
                patch.multiple(update, git=Mock(side_effect=git), rendered=Mock(return_value="bot.example.com"),
                            require_cached_release=Mock(), stack=Mock(return_value=target),
                            has_computers=Mock(return_value=True), verify_checkout=Mock(),
                            command=Mock(side_effect=command), pull_images=Mock(side_effect=lambda *_: events.append(("pull",))),
                            drain_command=Mock(side_effect=drain_command)), patch.object(sys.stdin, "isatty", return_value=tty), \
                patch("builtins.input", side_effect=answers), redirect_stdout(io.StringIO()) as stdout:
            try:
                update.apply(self.old, self.new, now=now, scheduled=scheduled)
            except ProofError as error:
                return events, str(error)
            except KeyboardInterrupt:
                return events, "interrupted"
            finally:
                self.apply_output = stdout.getvalue()
        return events, ""

    def test_failed_backup_leaves_the_running_release_untouched(self):
        events, error = self.run_apply(fail_backup=True)
        self.assertEqual(error, "Pre-update backup failed.")
        self.assertEqual(events, [("pull",), ("drain", 1800), ("backup",), ("end",)])
        self.assertFalse(self.recovery.exists())

    def test_rolling_update_backs_up_quiesced_under_the_update_drain(self):
        # backup.sh refuses to copy running services, so the rolling path must quiesce like maintenance.
        events, error = self.run_apply(rolling_update=True)
        self.assertEqual(error, "")
        self.assertEqual(events, [("pull",), ("drain", 1800), ("backup",), ("end",), ("rolling switch",)])

    def test_rolling_update_honours_now_and_the_scheduled_wait(self):
        events, error = self.run_apply(rolling_update=True, drain=(3,), now=True)
        self.assertEqual(error, "")
        self.assertEqual(events, [("pull",), ("drain", 0), ("backup",), ("end",), ("rolling switch",)])
        events, error = self.run_apply(rolling_update=True, drain=(3,), scheduled=True)
        self.assertEqual(error, "")
        self.assertEqual(events, [("pull",), ("drain", 1800), ("end",)])

    def test_failed_rolling_backup_leaves_the_running_release_untouched(self):
        events, error = self.run_apply(rolling_update=True, fail_backup=True)
        self.assertEqual(error, "Pre-update backup failed.")
        self.assertEqual(events, [("pull",), ("drain", 1800), ("backup",), ("end",)])

    def test_timeout_can_wait_another_half_hour(self):
        events, error = self.run_apply(drain=(3, 0), tty=True, answers=("w",))
        self.assertEqual(error, "")
        self.assertEqual(events[:4], [("pull",), ("drain", 1800), ("drain", 1800), ("backup",)])
        self.assertEqual(events[-1], ("end",))

    def test_timeout_can_update_now(self):
        events, error = self.run_apply(drain=(3,), tty=True, answers=("n",))
        self.assertEqual(error, "")
        self.assertEqual(events[:3], [("pull",), ("drain", 1800), ("backup",)])
        self.assertEqual(events[-1], ("end",))

    def test_timeouts_cancel_or_skip_and_clear_the_drain(self):
        for options, message in (({"tty": True, "answers": ("c",)}, "cancelled"),
                                 ({}, "no interactive terminal"), ({"scheduled": True}, "next timer")):
            with self.subTest(options=options):
                events, error = self.run_apply(drain=(3,), **options)
                self.assertEqual(error, "")
                self.assertEqual(events, [("pull",), ("drain", 1800), ("end",)])
                self.assertIn(message, self.apply_output)
                self.assertEqual(self.manifest_path.read_text(), self.old.text)

    def test_apply_now_still_drains(self):
        events, error = self.run_apply(drain=(3,), now=True)
        self.assertEqual(error, "")
        self.assertEqual(events[:4], [("pull",), ("drain", 0), ("backup",), ("switch", self.new.commit)])
        self.assertEqual(events[-1], ("end",))

    def test_missing_drain_command_keeps_the_legacy_update_path(self):
        events, error = self.run_apply(drain=(1,))
        self.assertEqual(error, "")
        self.assertIn("cannot wait for running work", self.apply_output)
        self.assertEqual(events[:4], [("pull",), ("drain", 1800), ("backup",), ("switch", self.new.commit)])
        self.assertEqual(events[-1], ("smoke",))

    def test_worker_down_after_begin_continues_and_clears_the_drain(self):
        events, error = self.run_apply(drain=(4,))
        self.assertEqual(error, "")
        self.assertIn("cannot wait for running work", self.apply_output)
        self.assertEqual(events[:3], [("pull",), ("drain", 1800), ("backup",)])
        self.assertEqual(events[-1], ("end",))

    def test_interrupt_during_begin_clears_an_uncertain_drain(self):
        events, error = self.run_apply(drain=(KeyboardInterrupt(),))
        self.assertEqual(error, "interrupted")
        self.assertEqual(events, [("pull",), ("drain", 1800), ("end",)])

    def test_failed_pull_neither_quiesces_for_a_backup_nor_switches(self):
        events = []
        git = Mock(side_effect=lambda *args: self.old.commit if args[0] == "rev-parse" else "")
        with patch.multiple(update, git=git, rendered=Mock(),
                            require_cached_release=Mock(), stack=Mock(), has_computers=Mock(return_value=True),
                            verify_checkout=Mock(), command=Mock(side_effect=lambda *_a, **_k: events.append(("backup",))),
                            pull_images=Mock(side_effect=ProofError("Could not pull the pinned app image."))):
            with self.assertRaisesRegex(ProofError, "Could not pull"):
                update.apply(self.old, self.new)
        self.assertEqual(events, [])
        self.assertFalse(self.recovery.exists())

    def pull(self, outcomes):
        """Run pull_images with one scripted Docker result per call; return the pulled references."""
        calls = []

        def run(args, **kwargs):
            calls.append(args[-1])
            outcome = outcomes.pop(0)
            if outcome is not None:
                raise outcome
            return subprocess.CompletedProcess(args, 0, b"", b"")

        stderr = io.StringIO()
        with patch.object(update.subprocess, "run", side_effect=run), \
                patch.object(update.time, "sleep") as sleep, redirect_stderr(stderr):
            try:
                update.pull_images(self.new, False)
                error = ""
            except ProofError as failure:
                error = str(failure)
        return calls, sleep, error, stderr.getvalue()

    def test_pull_retries_an_interrupted_download_then_continues(self):
        reset = subprocess.CalledProcessError(1, "docker", stderr=b"read: connection reset by peer\n")
        calls, sleep, error, log = self.pull([reset, None, None])
        self.assertEqual(error, "")
        self.assertEqual(calls, [self.new.image("app"), self.new.image("app"), self.new.image("edge")])
        self.assertEqual(sleep.call_count, 1)
        self.assertIn("attempt 1 of 4", log)

    def test_pull_reports_dockers_reason_without_signed_url_parameters(self):
        message = (b"Get \"https://user:secret@pkg-containers.example.test/blob?X-Amz-Signature=abc&X-Amz-Credential=key\": "
                   b"read tcp [2001:db8::1]:443: read: connection reset by peer\x1b[0m\n")
        failure = subprocess.CalledProcessError(1, "docker", stderr=message)
        calls, sleep, error, _ = self.pull([failure] * update.PULL_ATTEMPTS)
        self.assertEqual(len(calls), update.PULL_ATTEMPTS)
        self.assertEqual(sleep.call_count, update.PULL_ATTEMPTS - 1)
        self.assertIn("Could not pull the pinned app image", error)
        self.assertIn("connection reset by peer", error)
        for leaked in ("secret", "user:", "X-Amz", "abc", "key", "\x1b", "[0m"):
            self.assertNotIn(leaked, error)

    def test_compose_configuration_must_resolve_to_the_verified_image_set(self):
        config = {
            "api": {"image": self.old.image("app")},
            "worker": {"image": self.old.image("app")},
            "migrate": {"image": self.old.image("app")},
            "caddy": {"image": self.old.image("edge"), "environment": {"OWNBOT_HOST": "bot.example.test"}},
            "postgres": {"image": f"postgres@sha256:{'a' * 64}"},
        }
        target = Mock()
        target.run.return_value = json.dumps({"services": config})
        self.assertEqual(update.rendered(target, self.old, False), "bot.example.test")
        config["api"]["image"] = "example.test/app:latest"
        target.run.return_value = json.dumps({"services": config})
        with self.assertRaisesRegex(ProofError, "image pins differ"):
            update.rendered(target, self.old, False)

    def test_bootstrap_generates_independent_secrets_in_a_private_file(self):
        self.env.unlink()
        socket = self.env.with_name("socket")
        socket.touch()
        stdin = io.StringIO("GOOGLE_OAUTH_CLIENT_ID=test.apps.googleusercontent.com\n"
                            "GOOGLE_OAUTH_CLIENT_SECRET=synthetic-credential\n")
        output = io.StringIO()
        with patch.multiple(update, DOCKER_SOCKET=socket, git=Mock(return_value=self.old.commit),
                            pull_images=Mock(), stack=Mock()), patch.object(
                release, "verify_images") as verify, patch.object(sys, "stdin", stdin), redirect_stdout(output):
            update.bootstrap("bot.example.test", "owner@example.test", self.old.version)
            verify.assert_called_once_with(self.old)
        self.assertEqual(output.getvalue(), "")
        self.assertEqual(self.env.stat().st_mode & 0o777, 0o600)
        values = dict(line.split("=", 1) for line in self.env.read_text().splitlines())
        self.assertEqual(values["GOOGLE_OAUTH_CLIENT_SECRET"], "synthetic-credential")
        secrets = [values[key] for key in (
            "POSTGRES_PASSWORD", "OWNBOT_DB_PASSWORD", "BETTER_AUTH_SECRET", "OWNBOT_SECRETS_KEY",
            "SANDBOX_SUPERVISOR_TOKEN", "SUPERVISOR_MASTER_KEY", "SANDBOX_SCREEN_KEY",
        )]
        self.assertEqual(len(set(secrets)), len(secrets))
        self.assertTrue(all(len(value) == 64 for value in secrets))

    def test_failed_smoke_restores_the_previous_manifest_and_environment_then_restarts(self):
        with redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
            events, error = self.run_apply(fail_smoke=True)
        self.assertIn("previous release manifest and stack were restored", error)
        self.assertEqual(events[:4], [("pull",), ("drain", 1800), ("backup",), ("switch", self.new.commit)])
        self.assertEqual(events[-4], ("switch", self.old.commit))
        self.assertEqual(events[-3][:7], ("up", "-d", "--no-build", "--pull", "never", "--wait", "--wait-timeout"))
        self.assertEqual(events[-2:], [("smoke",), ("end",)])
        self.assertEqual(self.env.read_text(), self.previous_env)
        self.assertEqual(self.manifest_path.read_text(), self.old.text)
        self.assertEqual(self.env.stat().st_mode & 0o777, 0o600)
        self.assertFalse(self.recovery.exists())

    def test_rollback_failure_retains_the_recovery_checkpoint(self):
        with redirect_stderr(io.StringIO()):
            events, error = self.run_apply(fail_smoke=True, fail_rollback=True)
        self.assertIn("Update and rollback failed", error)
        self.assertEqual(events[-1], ("end",))
        self.assertEqual((self.recovery / release.ASSET).read_text(), self.old.text)

    def test_accepts_a_release_only_after_smoke_and_preserves_other_env_values(self):
        events, error = self.run_apply()
        self.assertEqual(error, "")
        self.assertEqual(events[:4], [("pull",), ("drain", 1800), ("backup",), ("switch", self.new.commit)])
        self.assertEqual(events[-2:], [("smoke",), ("end",)])
        self.assertEqual(self.manifest_path.read_text(), self.new.text)
        self.assertIn("BETTER_AUTH_SECRET=synthetic-private-value\n", self.env.read_text())
        self.assertIn(f"OWNBOT_APP_DIGEST={self.new.pins['OWNBOT_APP_DIGEST']}\n", self.env.read_text())
        self.assertFalse(self.recovery.exists())

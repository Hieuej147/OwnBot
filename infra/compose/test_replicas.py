"""Check Compose replica wiring and the updater's surge and drain order."""

import sys
import unittest
from unittest.mock import Mock, patch

import yaml

from deployment import HERE, PRODUCTION, ProofError, Target

sys.path.insert(0, str(HERE.parent / "updater"))
import rolling


class ReplicaComposeTests(unittest.TestCase):
    def test_application_services_use_internal_ports_and_replica_defaults(self):
        services = yaml.safe_load((HERE / "docker-compose.prod.yml").read_text())["services"]
        for role, env_name in (("api", "API"), ("worker", "WORKER")):
            with self.subTest(role=role):
                service = services[role]
                self.assertEqual(service["scale"], f"${{OWNBOT_{env_name}_REPLICAS:-1}}")
                self.assertEqual(service["mem_limit"], f"${{OWNBOT_{env_name}_MEMORY_LIMIT:-0}}")
                self.assertNotIn("ports", service)
                self.assertNotIn("network_mode", service)
                self.assertIn("application", service["networks"])
                self.assertEqual(service["environment"]["DB_POOL_MAX"], "${DB_POOL_MAX:-10}")
                self.assertEqual(service["environment"]["DATABASE_URL"].split("@")[1], "postgres:5432/ownbot")
        self.assertEqual(services["postgres"]["ports"], ["127.0.0.1:15432:5432"])
        self.assertNotIn("network_mode", services["caddy"])
        self.assertNotIn("8080:8080", services["caddy"]["ports"])

    def test_health_discovery_and_supervisor_use_private_network_paths(self):
        edge = (HERE / "Caddyfile.upstream.bridge").read_text()
        self.assertIn("lb_policy least_conn", edge)
        self.assertIn("resolvers udp/api-discovery:5353", edge)
        self.assertIn("/health", (HERE / "api-discovery.mjs").read_text())
        overlay = yaml.safe_load((HERE / "docker-compose.computers.yml").read_text())["services"]
        self.assertEqual(overlay["supervisor"]["network_mode"], "host")
        self.assertEqual(overlay["api"]["environment"]["SANDBOX_SUPERVISOR_URL"], "http://127.0.0.1:4300")
        for role in rolling.APP_ROLES:
            self.assertIn("supervisor_socket:/run/ownbot-supervisor:ro", overlay[role]["volumes"])
            self.assertIn("model_gateway_socket:/run/ownbot-model:ro", overlay[role]["volumes"])

    def test_bridge_retries_safe_requests_without_ejecting_on_api_errors(self):
        edge = (HERE / "Caddyfile.upstream.bridge").read_text()
        self.assertRegex(edge, r"lb_retries [1-9]\d*")
        self.assertRegex(edge, r"lb_try_duration [1-9]\d*s")
        self.assertIn("lb_retry_match method GET HEAD", edge)
        # The API answers 503 for domain errors such as an unavailable screen or connector. A
        # status-based passive check would eject a healthy replica, the only one on 1+1 installs.
        # A draining replica leaves through its failing health probe before it closes instead.
        self.assertNotIn("unhealthy_status", edge)
        self.assertNotIn("rp.status_code", edge)
        self.assertIn("stream_close_delay 60s", edge)

    def test_fresh_target_rejects_existing_wal_spool_volumes(self):
        target = Target("ownbot-staging", HERE / "unused")
        for project in (target.project, PRODUCTION):
            with self.subTest(project=project), patch.object(target, "resources", return_value=False), \
                    patch.object(target, "volume_names", return_value={f"{project}_wal_spool"}), \
                    patch("deployment.command") as command:
                with self.assertRaisesRegex(ProofError, "A destination or production volume already exists"):
                    target.check_fresh((443,))
                command.assert_not_called()


class RollingUpdaterTests(unittest.TestCase):
    def test_replaces_one_at_a_time_after_capacity_and_health_checks(self):
        for role in rolling.APP_ROLES:
            with self.subTest(role=role):
                calls = Mock()
                calls.containers.side_effect = [
                    {"a", "b"}, {"a", "b"}, {"a", "b", "c"}, {"b", "c"}, {"b", "c", "d"},
                ]
                target = Mock()
                calls.attach_mock(target.run, "compose")
                with patch.multiple(rolling, containers=calls.containers, wait_healthy=calls.health,
                                    require_ram=calls.ram, docker=calls.docker, wait_published=calls.published):
                    rolling.replace_replicas(target, role, {}, 2)
                events = [entry[0] for entry in calls.mock_calls]
                published = ["published"] if role == "api" else []
                swap = ["ram", "containers", "compose", "containers", "health", *published, "docker", "docker"]
                self.assertEqual(events, ["containers", "health", *swap, *swap])
                self.assertEqual([call.args[-1] for call in calls.health.call_args_list], [{"a", "b"}, {"c"}, {"d"}])
                self.assertEqual([call.args[-1] for call in calls.docker.call_args_list], ["a", "a", "b", "b"])
                self.assertIn("--no-recreate", target.run.call_args.args)
                self.assertIn(f"{role}=3", target.run.call_args.args)
                self.assertEqual("SIGUSR2" in calls.docker.call_args_list[0].args, role == "worker")

    def test_unhealthy_surge_leaves_the_old_replica_running(self):
        target = Mock()
        with patch.multiple(rolling, containers=Mock(side_effect=[{"a"}, {"a"}, {"a", "b"}]),
                            require_ram=Mock(), wait_healthy=Mock(side_effect=[None, ProofError("unhealthy")]),
                            docker=Mock()):
            with self.assertRaisesRegex(ProofError, "unhealthy"):
                rolling.replace_replicas(target, "api", {}, 1)
            rolling.docker.assert_not_called()

    def test_insufficient_ram_prevents_a_surge(self):
        target = Mock()
        with patch.multiple(rolling, containers=Mock(return_value={"a"}), wait_healthy=Mock(),
                            require_ram=Mock(side_effect=ProofError("RAM"))):
            with self.assertRaisesRegex(ProofError, "RAM"):
                rolling.replace_replicas(target, "worker", {}, 1)
            target.run.assert_not_called()

    def test_connection_budget_includes_the_surge_and_auxiliary_connections(self):
        config = {"api": {"scale": 3}, "worker": {"scale": 2}}
        target = Mock()
        for available, succeeds in (("86", True), ("85", False)):
            with self.subTest(available=available):
                target.run.return_value = available
                if succeeds:
                    rolling.require_connections(target, config, config)
                else:
                    with self.assertRaisesRegex(ProofError, "max_connections"):
                        rolling.require_connections(target, config, config)

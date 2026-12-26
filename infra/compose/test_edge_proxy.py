import ipaddress
from itertools import combinations
import os
from pathlib import Path
import re
import subprocess
from tempfile import TemporaryDirectory
import unittest


HERE = Path(__file__).resolve().parent


class EdgeProxyTests(unittest.TestCase):
    def start(self, mode):
        with TemporaryDirectory(dir=HERE) as directory:
            launcher = Path(directory) / "ownbot-caddy-start"
            launcher.write_text('#!/bin/sh\nprintf "%s\\n" "$OWNBOT_EDGE_PROXY" "$@"\n')
            launcher.chmod(0o700)
            env = {"PATH": f"{directory}{os.pathsep}{os.defpath}"}
            if mode is not None:
                env["OWNBOT_EDGE_PROXY"] = mode
            return subprocess.run(
                ["sh", HERE / "caddy-entrypoint.sh", "caddy", "run"],
                env=env, capture_output=True, text=True, check=False,
            )

    def test_unset_and_empty_default_to_direct(self):
        for mode in (None, ""):
            with self.subTest(mode=mode):
                result = self.start(mode)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stdout.splitlines(), ["direct", "caddy", "run"])

    def test_supported_modes_select_shipped_configs(self):
        for mode in ("direct", "cloudflare"):
            with self.subTest(mode=mode):
                result = self.start(mode)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stdout.splitlines(), [mode, "caddy", "run"])
                self.assertTrue((HERE / f"Caddyfile.{mode}").is_file())
        self.assertIn('ENTRYPOINT ["/usr/local/bin/ownbot-caddy-entrypoint"]', (HERE / "Dockerfile").read_text())
        self.assertIn("import Caddyfile.{$OWNBOT_EDGE_PROXY:direct}", (HERE / "Caddyfile").read_text())

    def test_refuses_unknown_modes_before_running_caddy(self):
        for mode in ("other", "../Caddyfile.direct", "*", "direct\n#"):
            with self.subTest(mode=mode):
                result = self.start(mode)
                self.assertEqual(result.returncode, 1)
                self.assertEqual(result.stdout, "")
                self.assertIn("OWNBOT_EDGE_PROXY must be direct or cloudflare", result.stderr)

    def test_one_range_list_feeds_trust_and_peer_matching(self):
        config = (HERE / "Caddyfile").read_text()
        self.assertIn("trusted_proxies static {args[:]}", config)
        self.assertEqual(config.count("remote_ip 127.0.0.0/8 ::1 {$OWNBOT_EDGE_LOCAL_PEERS:127.0.0.1} {args[:]}"), 2)
        self.assertIn("client_ip_headers CF-Connecting-IP", config)
        self.assertIn("trusted_proxies_strict", config)
        cidr = r"(?<!\S)[\da-fA-F:.]+/\d+(?!\S)"
        self.assertEqual(re.findall(cidr, config), ["127.0.0.0/8", "127.0.0.0/8"])
        self.assertNotRegex((HERE / "Caddyfile.direct").read_text(), cidr)

    def test_cloudflare_cidrs_are_valid_and_non_overlapping(self):
        source = (HERE / "Caddyfile.cloudflare").read_text()
        self.assertIn("https://www.cloudflare.com/ips/", source)
        self.assertRegex(source, r"\b\d{4}-\d{2}-\d{2}\b")
        lines = [line for line in source.splitlines() if line and not line.startswith("#")]
        self.assertEqual(len(lines), 1)
        directive, snippet, *cidrs = lines[0].split()
        self.assertEqual((directive, snippet), ("import", "cloudflare_sites"))
        self.assertTrue(all(re.search(r"/\d+$", cidr) for cidr in cidrs))
        ranges = [ipaddress.ip_network(cidr) for cidr in cidrs]
        self.assertEqual({block.version for block in ranges}, {4, 6})
        for first, second in combinations(ranges, 2):
            self.assertFalse(first.overlaps(second), f"{first} overlaps {second}")


if __name__ == "__main__":
    unittest.main()

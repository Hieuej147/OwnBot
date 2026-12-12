import { spawnSync } from "node:child_process";
import { expect, test } from "vitest";
import { createComputerService } from "../../../apps/supervisor/src/computers.ts";
import { createDockerEngine } from "../../../apps/supervisor/src/docker-engine.ts";
import { createDockerProviderStorage } from "../../../apps/supervisor/src/provider-docker.ts";
import { PROVIDER_RELEASES, providerVolumeNames } from "../../../apps/supervisor/src/provider-lock.ts";
import { DEFAULT_LIMITS } from "../../../apps/supervisor/src/spec.ts";

const image = process.env.PROVIDER_INSTALL_TEST_IMAGE ?? "";
const enabled = process.env.VERIFY_PROVIDER_DOWNLOAD === "1" && /^sha256:[0-9a-f]{64}$/.test(image);

test.skipIf(!enabled).each(PROVIDER_RELEASES)("installs the locked $id CLI and verifies its version offline", async (release) => {
  const deployment = `provtest-${crypto.randomUUID().slice(0, 10)}`;
  const config = { deployment, image, proxyImage: image, egressDns: [], masterKey: "m".repeat(48), limits: DEFAULT_LIMITS };
  const engine = createDockerEngine();
  const computers = createComputerService({ config, engine });
  const storage = createDockerProviderStorage(config, engine, computers);
  const volumes = providerVolumeNames(deployment, release);
  try {
    expect(await storage.installed(release)).toBe(false);
    await storage.install(release);
    expect(await storage.installed(release)).toBe(true);
    expect(await storage.ready(release)).toBe(false);
    if (release.key) {
      await storage.setKey(release, "ownbot-offline-test-key");
      expect(await storage.ready(release)).toBe(true);
    }
    await storage.disconnect(release);
    expect(await storage.ready(release)).toBe(false);
    expect(await storage.installed(release)).toBe(true);
  } finally {
    spawnSync("docker", ["volume", "rm", volumes.home, volumes.runtime], { stdio: "ignore" });
  }
}, 230_000);

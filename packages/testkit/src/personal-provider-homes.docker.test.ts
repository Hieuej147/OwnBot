import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { expect, test } from "vitest";
import { computerOwnerKey } from "@ownbot/runner/sandbox/lifecycle.ts";
import { createComputerService } from "../../../apps/supervisor/src/computers.ts";
import { createDockerEngine } from "../../../apps/supervisor/src/docker-engine.ts";
import { createLocalProviderHomeStore } from "../../../apps/supervisor/src/provider-home-store.ts";
import { inspectProviderRelease, PROVIDER_HOME, providerVolumeLabels, providerVolumeNames } from "../../../apps/supervisor/src/provider-lock.ts";
import { DEFAULT_LIMITS, LABEL, resourceNames, runtimeProfile } from "../../../apps/supervisor/src/spec.ts";
import { emptySkillSnapshot } from "../../../apps/supervisor/src/skills.ts";
import { dockerTestRuntime } from "./docker-test-runtime.ts";

const image = process.env.SANDBOX_TEST_IMAGE ?? "";
const proxyImage = process.env.SANDBOX_PROXY_TEST_IMAGE ?? "";
const runtime = dockerTestRuntime();
const verify = process.env.VERIFY_SANDBOX === "1" && Boolean(process.env.SANDBOX_TEST_RUNTIME) &&
  [image, proxyImage].every((value) => /^sha256:[0-9a-f]{64}$/.test(value));
const docker = promisify(execFile);

test.skipIf(!verify).each(["claude", "opencode"])(`%s personal provider homes are isolated on Docker ${runtime}`, { timeout: 120_000 }, async (provider) => {
  const deployment = `personal-${crypto.randomUUID().slice(0, 8)}`;
  const config = { deployment, runtime, image, proxyImage, masterKey: "personal-computer-test-key".repeat(3), limits: DEFAULT_LIMITS, egressDns: [] };
  const engine = createDockerEngine(undefined, undefined, undefined, runtimeProfile(runtime));
  const homes = createLocalProviderHomeStore(deployment, engine);
  const a = { userId: crypto.randomUUID(), homeRef: crypto.randomUUID(), generation: 1 };
  const b = { userId: crypto.randomUUID(), homeRef: crypto.randomUUID(), generation: 1 };
  const botId = crypto.randomUUID();
  const release = inspectProviderRelease(provider)!;
  const { home: owner, runtime: pin } = providerVolumeNames(deployment, release);
  const service = createComputerService({ config, engine, homes, resolveProviderRuntime: async () => release });
  const ownerKey = computerOwnerKey(deployment, a.userId, botId);
  const request = {
    ownerKey, generation: 1, fence: 1, profile: "agent" as const, agentProvider: release.id, agentVersion: release.version,
    egress: { hosts: [], revision: 1 },
    skills: emptySkillSnapshot(release.id),
  };
  try {
    if (runtime === "runsc") {
      const { stdout } = await docker("docker", ["info", "--format", "{{json .Runtimes}}"], { timeout: 10_000 });
      expect(JSON.parse(stdout)).toHaveProperty("runsc");
    }
    const [aVolume, bVolume] = await Promise.all([homes.resolve(release.id, a, true), homes.resolve(release.id, b, true)]);
    await engine.createVolume(owner, providerVolumeLabels(deployment, release.id, "home"));
    await engine.createVolume(pin, providerVolumeLabels(deployment, release.id, "runtime"));
    const forged = { ...a, homeRef: b.homeRef };
    await expect(service.ensure(botId, { ...request, personalProviderHome: b })).rejects.toMatchObject({ code: "conflict" });
    await expect(service.ensure(botId, { ...request, personalProviderHome: forged })).rejects.toBeDefined();
    await expect(service.ensure(botId, { ...request, personalProviderHome: { ...a, generation: 2 } })).rejects.toBeDefined();

    const computer = await service.ensure(botId, { ...request, personalProviderHome: a }, { desktop: false });
    const { stdout } = await docker("docker", ["inspect", "--format", "{{json .Mounts}}", computer.providerRef], { timeout: 10_000 });
    const mounts: Array<{ Name: string; Destination: string }> = JSON.parse(stdout);
    expect(mounts.filter(({ Destination }) => Destination === PROVIDER_HOME)).toEqual([
      expect.objectContaining({ Name: aVolume }),
    ]);
    expect(mounts.map(({ Name }) => Name)).not.toContain(bVolume);
    expect(mounts.map(({ Name }) => Name)).not.toContain(owner);
    await homes.serialize(a, () => homes.remove(release.id, a));
    await expect(service.ensure(botId, { ...request, personalProviderHome: a })).rejects.toMatchObject({ code: "not_found" });
  } finally {
    const names = resourceNames(config, botId);
    await Promise.allSettled([engine.removeContainer(names.container), engine.removeContainer(names.proxy)]);
    await Promise.allSettled([engine.removeNetwork(names.network), engine.removeNetwork(names.outbound)]);
    const volumes = await engine.listVolumes({ [LABEL.deployment]: deployment });
    await Promise.allSettled(volumes.map((name) => engine.removeVolume(name)));
  }
});

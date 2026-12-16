import type Docker from "dockerode";
import { expect, test, vi } from "vitest";
import { createDockerEngine } from "./docker-engine.ts";
import { EngineUnavailableError } from "./engine.ts";
import { computerSpec, DEFAULT_LIMITS, proxySpec } from "./spec.ts";

const ownerKey = "a".repeat(64);
const botId = "11111111-1111-4111-8111-111111111111";
const config = { deployment: "test", image: "computer", proxyImage: "proxy", egressDns: [], masterKey: "b".repeat(48), limits: DEFAULT_LIMITS };

test.each([
  { Privileged: true },
  { CapAdd: ["SYS_ADMIN"] },
  { Mounts: [{ Type: "bind", Source: "/tmp", Target: "/test" }] },
  { NetworkMode: "host" },
  { SecurityOpt: ["no-new-privileges:true", "seccomp=unconfined"] },
])("the managed create path rejects an unsafe runtime configuration (%j)", async (override) => {
  const createContainer = vi.fn();
  const engine = createDockerEngine({ createContainer } as unknown as Docker);
  const spec = computerSpec(config, { ownerKey, botId, generation: 1 });
  const changed = { ...spec, body: { ...spec.body, HostConfig: { ...spec.body.HostConfig, ...override } } };
  await expect(engine.createContainer(changed)).rejects.toBeInstanceOf(EngineUnavailableError);
  expect(createContainer).not.toHaveBeenCalled();
});

test("the managed create path accepts the generated computer and proxy configurations", async () => {
  const createContainer = vi.fn();
  const engine = createDockerEngine({ createContainer } as unknown as Docker);
  await engine.createContainer(computerSpec(config, { ownerKey, botId, generation: 1 }));
  await engine.createContainer(proxySpec(config, ownerKey, botId, 1, { revision: 1, hosts: [] }));
  expect(createContainer).toHaveBeenCalledTimes(2);
});

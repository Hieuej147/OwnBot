import type Docker from "dockerode";
import { expect, test, vi } from "vitest";
import { createDockerEngine, verifyComputerRuntime } from "./docker-engine.ts";
import { EngineUnavailableError } from "./engine.ts";
import { computerSpec, DEFAULT_LIMITS, proxySpec, runtimeProfile } from "./spec.ts";

const ownerKey = "a".repeat(64);
const botId = "11111111-1111-4111-8111-111111111111";
const config = { deployment: "test", image: "computer", proxyImage: "proxy", egressDns: [], masterKey: "b".repeat(48), limits: DEFAULT_LIMITS };

test.each([
  { Privileged: true },
  { CapAdd: ["SYS_ADMIN"] },
  { Mounts: [{ Type: "bind", Source: "/tmp", Target: "/test" }] },
  { NetworkMode: "host" },
  { Runtime: undefined },
  { Runtime: "runsc" },
  { Runtime: "kata" },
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

test("a runsc engine requires runsc for computers and runc for the egress proxy", async () => {
  const createContainer = vi.fn();
  const engine = createDockerEngine({ createContainer } as unknown as Docker, undefined, undefined, runtimeProfile("runsc"));
  const target = { ownerKey, botId, generation: 1 };
  const selected = { ...config, runtime: "runsc" } as const;
  const proxy = proxySpec(selected, ownerKey, botId, 1, { revision: 1, hosts: [] });
  expect(proxy.body.HostConfig).toHaveProperty("Runtime", "runc");
  await expect(engine.createContainer(computerSpec(config, target))).rejects.toBeInstanceOf(EngineUnavailableError);
  await expect(engine.createContainer({
    ...proxy, body: { ...proxy.body, HostConfig: { ...(proxy.body.HostConfig as object), Runtime: "runsc" } },
  })).rejects.toBeInstanceOf(EngineUnavailableError);
  expect(createContainer).not.toHaveBeenCalled();
  await engine.createContainer(computerSpec(selected, { ...target, proxyAddress: "172.30.0.2" }));
  await engine.createContainer(proxy);
  expect(createContainer).toHaveBeenCalledTimes(2);
});

test("a runc engine with a runsc member runtime creates both owner and member computers", async () => {
  const createContainer = vi.fn();
  const engine = createDockerEngine({ createContainer } as unknown as Docker, undefined, undefined, runtimeProfile("runc"),
    undefined, runtimeProfile("runsc"));
  const mixed = { ...config, runtime: "runc", memberRuntime: "runsc" } as const;
  const target = { ownerKey, botId, generation: 1, proxyAddress: "172.30.0.2" };
  await engine.createContainer(computerSpec(mixed, target));
  await engine.createContainer(computerSpec(mixed, { ...target, memberComputer: true }));
  expect(createContainer.mock.calls.map(([options]) => options.HostConfig.Runtime)).toEqual(["runc", "runsc"]);
  const kata = computerSpec(mixed, target);
  await expect(engine.createContainer({ ...kata, body: { ...kata.body, HostConfig: { ...kata.body.HostConfig, Runtime: "kata" } } }))
    .rejects.toBeInstanceOf(EngineUnavailableError);
});

test("only a runsc computer runs without Docker's seccomp profile, which gVisor applies inside its own kernel", async () => {
  const createContainer = vi.fn();
  const engine = createDockerEngine({ createContainer } as unknown as Docker, undefined, undefined, runtimeProfile("runsc"));
  const selected = { ...config, runtime: "runsc" } as const;
  const computer = computerSpec(selected, { ownerKey, botId, generation: 1, proxyAddress: "172.30.0.2" });
  expect(computer.body.HostConfig.SecurityOpt).toEqual(["no-new-privileges:true", "seccomp=unconfined"]);
  expect(computerSpec(config, { ownerKey, botId, generation: 1 }).body.HostConfig.SecurityOpt).toEqual(["no-new-privileges:true"]);
  const proxy = proxySpec(selected, ownerKey, botId, 1, { revision: 1, hosts: [] });
  const unconfinedProxy = { ...proxy, body: { ...proxy.body, HostConfig: { ...(proxy.body.HostConfig as object), SecurityOpt: ["no-new-privileges:true", "seccomp=unconfined"] } } };
  await expect(engine.createContainer(unconfinedProxy)).rejects.toBeInstanceOf(EngineUnavailableError);
  for (const SecurityOpt of [["seccomp=unconfined"], ["no-new-privileges:true"], ["no-new-privileges:true", "seccomp=unconfined", "apparmor=unconfined"]]) {
    const changed = { ...computer, body: { ...computer.body, HostConfig: { ...computer.body.HostConfig, SecurityOpt } } };
    await expect(engine.createContainer(changed as unknown as typeof computer)).rejects.toBeInstanceOf(EngineUnavailableError);
  }
  expect(createContainer).not.toHaveBeenCalled();
  await engine.createContainer(computer);
  expect(createContainer).toHaveBeenCalledTimes(1);
});

test("startup queries Docker for runsc only when selected", async () => {
  const info = vi.fn().mockResolvedValue({ Runtimes: { runsc: { path: "runsc" } } });
  await expect(verifyComputerRuntime({ info }, runtimeProfile("runc"))).resolves.toBeUndefined();
  expect(info).not.toHaveBeenCalled();
  await expect(verifyComputerRuntime({ info }, runtimeProfile("runsc"))).resolves.toBeUndefined();
  expect(info).toHaveBeenCalledTimes(1);
});

test("startup rejects runsc if Docker has no runtime entry or cannot return info", async () => {
  const info = vi.fn().mockResolvedValueOnce({ Runtimes: { runc: {} }, DefaultRuntime: "runsc" })
    .mockRejectedValueOnce(new Error("Docker unavailable"));
  await expect(verifyComputerRuntime({ info }, runtimeProfile("runsc"))).rejects.toThrow(/SUPERVISOR_RUNTIME=runsc.*register/);
  await expect(verifyComputerRuntime({ info }, runtimeProfile("runsc"))).rejects.toThrow(/SUPERVISOR_RUNTIME=runsc.*docker info failed/);
});

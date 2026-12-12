import type Docker from "dockerode";
import { expect, test, vi } from "vitest";
import { verifyWebAccessFirewall } from "./egress-probe.ts";

const bridge = "ownbot-crABC123";

function fakeDocker(options: { bridge?: string; internal?: boolean; ipv6?: boolean; exit?: number } = {}) {
  const probe = { start: vi.fn(async () => {}), wait: vi.fn(async () => ({ StatusCode: options.exit ?? 0 })), remove: vi.fn(async () => {}) };
  const createContainer = vi.fn(async (_spec: Docker.ContainerCreateOptions) => probe);
  const docker = {
    getNetwork: () => ({ inspect: async () => ({
      Driver: "bridge", Internal: options.internal ?? false, EnableIPv6: options.ipv6 ?? false,
      Options: { "com.docker.network.bridge.name": options.bridge ?? bridge },
      IPAM: { Config: [{ Gateway: "172.31.0.1" }] },
    }) }),
    createContainer,
  } as unknown as Docker;
  return { docker, createContainer, probe };
}

test.each([{ bridge: "br-foreign" }, { internal: true }, { ipv6: true }])("a bridge with unexpected settings cannot prove host firewall enforcement", async (options) => {
  const fake = fakeDocker(options);
  await expect(verifyWebAccessFirewall(fake.docker, "bot-network", bridge, "image")).resolves.toBe(false);
  expect(fake.createContainer).not.toHaveBeenCalled();
});

test.each([0, 1])("the probe's exit %i decides verification and the disposable container is removed", async (exit) => {
  const fake = fakeDocker({ exit });
  await expect(verifyWebAccessFirewall(fake.docker, "bot-network", bridge, "image")).resolves.toBe(exit === 0);
  expect(fake.createContainer).toHaveBeenCalledWith(expect.objectContaining({
    Image: "image", User: "1000:1000", Entrypoint: ["node", "-e", expect.any(String), "172.31.0.1"],
    HostConfig: expect.objectContaining({ NetworkMode: "bot-network", CapDrop: ["ALL"], ReadonlyRootfs: true }),
  }));
  expect(fake.probe.remove).toHaveBeenCalledWith({ force: true });
});

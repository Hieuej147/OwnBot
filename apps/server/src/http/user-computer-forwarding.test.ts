import { beforeEach, expect, test, vi } from "vitest";

const interfaces = vi.hoisted(() => ({ current: {} as Record<string, object[]> }));
vi.mock("node:os", async (original) => ({
  ...await original<typeof import("node:os")>(),
  networkInterfaces: () => interfaces.current,
}));

const { readComputerForwarding } = await import("./user-computer-forwarding.ts");

const secretsKey = "s".repeat(32);
const bridge = (address: string) => ({ address, family: "IPv4", internal: false });

beforeEach(() => {
  interfaces.current = {
    lo: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
    eth0: [bridge("172.30.92.7"), { address: "fd80::7", family: "IPv6", internal: false }],
    eth1: [bridge("172.18.0.4")],
  };
});

test("derives each replica's forwarding origin from its address on the application subnet", () => {
  expect(readComputerForwarding({ OWNBOT_DESKTOP_FORWARD_SUBNET: "172.30.92.0/24", OWNBOT_SECRETS_KEY: secretsKey, PORT: "3100" }))
    .toEqual({ origin: "http://172.30.92.7:3100", key: secretsKey });
});

test("prefers an explicit forwarding secret and origin over the subnet defaults", () => {
  const key = "k".repeat(32);
  expect(readComputerForwarding({
    OWNBOT_DESKTOP_FORWARD_SUBNET: "172.30.92.0/24", OWNBOT_SECRETS_KEY: secretsKey,
    USER_DEVICE_FORWARD_SECRET: key, USER_DEVICE_FORWARD_ORIGIN: "http://10.0.0.5:3000",
  })).toEqual({ origin: "http://10.0.0.5:3000", key });
});

test("leaves forwarding off without a subnet or explicit settings", () => {
  expect(readComputerForwarding({ OWNBOT_SECRETS_KEY: secretsKey })).toBeUndefined();
});

test("refuses a malformed subnet or an ambiguous replica address", () => {
  for (const subnet of ["172.30.92.0", "172.30.92.0/33", "fd80::/64", "172.30.92.0/24/1"]) {
    expect(() => readComputerForwarding({ OWNBOT_DESKTOP_FORWARD_SUBNET: subnet, OWNBOT_SECRETS_KEY: secretsKey }))
      .toThrow("OWNBOT_DESKTOP_FORWARD_SUBNET must be an IPv4 CIDR");
  }
  expect(() => readComputerForwarding({ OWNBOT_DESKTOP_FORWARD_SUBNET: "192.168.9.0/24", OWNBOT_SECRETS_KEY: secretsKey }))
    .toThrow("The API must have one address on OWNBOT_DESKTOP_FORWARD_SUBNET");
  interfaces.current.eth2 = [bridge("172.30.92.8")];
  expect(() => readComputerForwarding({ OWNBOT_DESKTOP_FORWARD_SUBNET: "172.30.92.0/24", OWNBOT_SECRETS_KEY: secretsKey }))
    .toThrow("The API must have one address on OWNBOT_DESKTOP_FORWARD_SUBNET");
});

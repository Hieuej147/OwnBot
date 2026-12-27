import { EventEmitter } from "node:events";
import { beforeEach, expect, test, vi } from "vitest";

type Outcome = "connect" | "refused" | "timeout" | "unreachable";
// Each probe target answers with the next outcome of its list; the last one repeats.
const { answers, attempts } = vi.hoisted(() => ({ answers: new Map<string, Outcome[]>(), attempts: [] as string[] }));

vi.mock("node:net", async (original) => ({
  ...await original<typeof import("node:net")>(),
  connect: ({ host, port }: { host: string; port: number }) => {
    const target = `${host}:${port}`;
    attempts.push(target);
    const list = answers.get(target) ?? ["timeout"];
    const outcome = list.length > 1 ? list.shift()! : list[0]!;
    const socket = Object.assign(new EventEmitter(), { destroy: () => {} });
    queueMicrotask(() => {
      if (outcome === "connect" || outcome === "timeout") socket.emit(outcome);
      else socket.emit("error", Object.assign(new Error(outcome), { code: outcome === "refused" ? "ECONNREFUSED" : "EHOSTUNREACH" }));
    });
    return socket;
  },
}));

const { computerOffline } = await import("./offline-probe.ts");
const gateway = "10.42.1.1";
const nodeIp = "172.27.0.3";
const pause = vi.fn(async () => {});

beforeEach(() => {
  answers.clear();
  attempts.length = 0;
  pause.mockClear();
});

test("Docker: a silent network is offline and a refusing gateway is a reachable host", async () => {
  await expect(computerOffline({ gateway, pause })).resolves.toBe(true);
  expect(attempts.sort()).toEqual(["1.1.1.1:443", "10.42.1.1:22", "10.42.1.1:4300", "8.8.8.8:53"]);
  answers.set(`${gateway}:22`, ["refused"]);
  await expect(computerOffline({ gateway, pause })).resolves.toBe(false);
  answers.set(`${gateway}:22`, ["unreachable"]);
  answers.set("1.1.1.1:443", ["connect"]);
  await expect(computerOffline({ gateway, pause })).resolves.toBe(false);
  expect(pause).not.toHaveBeenCalled();
});

test("Kubernetes: a NetworkPolicy that rejects every probe leaves the computer offline", async () => {
  // kube-router answers denied packets with icmp-port-unreachable, which reads as a refusal.
  for (const target of ["1.1.1.1:443", "8.8.8.8:53", `${nodeIp}:10250`, `${nodeIp}:6443`, `${gateway}:10250`]) answers.set(target, ["refused"]);
  await expect(computerOffline({ gateway, nodeIp, pause })).resolves.toBe(true);
  expect(attempts.sort()).toEqual(["1.1.1.1:443", "10.42.1.1:10250", "172.27.0.3:10250", "172.27.0.3:6443", "8.8.8.8:53"]);
});

test("Kubernetes: an accepted connection to a public resolver or the node is a direct route", async () => {
  for (const target of ["1.1.1.1:443", `${nodeIp}:10250`, `${gateway}:10250`]) {
    answers.clear();
    answers.set(target, ["connect"]);
    pause.mockClear();
    await expect(computerOffline({ gateway, nodeIp, pause })).resolves.toBe(false);
    expect(pause).toHaveBeenCalledTimes(29);
  }
});

test("Kubernetes: the computer waits for a NetworkPolicy that is enforced after it starts", async () => {
  // The policy engine programs a new pod's rules a few seconds after the pod starts.
  answers.set("1.1.1.1:443", ["connect", "connect", "refused"]);
  answers.set("8.8.8.8:53", ["connect", "refused"]);
  await expect(computerOffline({ gateway, nodeIp, pause })).resolves.toBe(true);
  expect(pause).toHaveBeenCalledTimes(2);
});

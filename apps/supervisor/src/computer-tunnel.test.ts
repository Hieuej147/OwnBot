import { type Server, createServer, request } from "node:http";
import { type AddressInfo, connect, createServer as createTcpServer } from "node:net";
import { afterEach, expect, test } from "vitest";
import { createComputerTunnel } from "./computer-tunnel.ts";
import type { DockerEngine } from "./engine.ts";
import { COMPUTER_PORT, LABEL } from "./spec.ts";

const TOKEN = "t".repeat(40);
const servers: Array<{ close(): void }> = [];
afterEach(() => servers.splice(0).forEach((server) => server.close()));

type Container = { name: string; labels: Record<string, string>; running: boolean; ip: string };
const computer = (name: string, ip: string, labels: Record<string, string> = {}, running = true): Container => ({
  name, ip, running, labels: { [LABEL.managed]: "true", [LABEL.deployment]: "production", [LABEL.kind]: "computer", ...labels },
});

/** A fake engine that filters by labels like Docker does. */
function engine(containers: Container[]): Pick<DockerEngine, "listContainers" | "inspectContainer"> {
  return {
    listContainers: async (labels) => containers
      .filter((entry) => Object.entries(labels).every(([key, value]) => entry.labels[key] === value))
      .map(({ name, labels, running }) => ({ name, labels, state: running ? "running" : "exited" })),
    inspectContainer: async (name) => {
      const found = containers.find((entry) => entry.name === name);
      return found ? { instance: name, labels: found.labels, running: found.running, ip: found.ip, networks: { net: found.ip } } : null;
    },
  };
}

/** The computer: echoes what it receives. The supervisor: the tunnel, which dials the computer for every target. */
async function supervisor(containers: Container[]) {
  const echo = createTcpServer((socket) => socket.pipe(socket));
  await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve));
  servers.push(echo);
  const dialed: string[] = [];
  const tunnel = createComputerTunnel({
    deployment: "production", token: TOKEN, engine: engine(containers),
    dial: (host, port) => {
      dialed.push(`${host}:${port}`);
      return connect((echo.address() as AddressInfo).port, "127.0.0.1");
    },
  });
  const server: Server = createServer((_request, response) => response.end());
  server.on("connect", tunnel.handle);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  return { port: (server.address() as AddressInfo).port, dialed };
}

/** Sends CONNECT and, when accepted, one line through the tunnel. */
function open(port: number, target: string, auth?: string): Promise<{ status: number; echoed?: string }> {
  return new Promise((resolve, reject) => {
    const connectRequest = request({
      host: "127.0.0.1", port, method: "CONNECT", path: target, agent: false,
      headers: auth === undefined ? {} : { "proxy-authorization": auth },
    });
    connectRequest.once("error", reject);
    connectRequest.once("connect", (response, socket) => {
      if (response.statusCode !== 200) {
        socket.destroy();
        resolve({ status: response.statusCode ?? 0 });
        return;
      }
      socket.once("data", (data) => {
        socket.destroy();
        resolve({ status: 200, echoed: data.toString() });
      });
      socket.write("ping");
    });
    connectRequest.end();
  });
}

test("a supervisor-token CONNECT reaches a running computer of this deployment", async () => {
  const { port, dialed } = await supervisor([computer("ownbot-production-c-1", "172.20.0.2")]);
  await expect(open(port, `172.20.0.2:${COMPUTER_PORT}`, `Bearer ${TOKEN}`)).resolves.toEqual({ status: 200, echoed: "ping" });
  expect(dialed).toEqual([`172.20.0.2:${COMPUTER_PORT}`]);
});

test("the tunnel refuses a missing or wrong token, other ports, names, other deployments, stopped computers and other containers", async () => {
  const { port, dialed } = await supervisor([
    computer("ownbot-production-c-1", "172.20.0.2"),
    computer("ownbot-staging-c-1", "172.20.0.3", { [LABEL.deployment]: "staging" }),
    computer("ownbot-production-c-2", "172.20.0.4", {}, false),
    computer("ownbot-production-p-1", "172.20.0.5", { [LABEL.kind]: "proxy" }),
  ]);
  const target = `172.20.0.2:${COMPUTER_PORT}`;
  await expect(open(port, target)).resolves.toEqual({ status: 407 });
  await expect(open(port, target, `Bearer ${"x".repeat(40)}`)).resolves.toEqual({ status: 407 });
  await expect(open(port, target, TOKEN)).resolves.toEqual({ status: 407 });
  for (const refused of ["172.20.0.2:22", "172.20.0.2:4750", `localhost:${COMPUTER_PORT}`, `169.254.169.254:${COMPUTER_PORT}`,
    `172.20.0.3:${COMPUTER_PORT}`, `172.20.0.4:${COMPUTER_PORT}`, `172.20.0.5:${COMPUTER_PORT}`, `172.20.0.9:${COMPUTER_PORT}`]) {
    await expect(open(port, refused, `Bearer ${TOKEN}`)).resolves.toEqual({ status: 403 });
  }
  expect(dialed).toEqual([]);
});

test("an unreachable computer answers 502 instead of a silent close", async () => {
  const tunnel = createComputerTunnel({
    deployment: "production", token: TOKEN, engine: engine([computer("ownbot-production-c-1", "172.20.0.2")]),
    dial: () => connect(1, "127.0.0.1"),
  });
  const server = createServer();
  server.on("connect", tunnel.handle);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  await expect(open((server.address() as AddressInfo).port, `172.20.0.2:${COMPUTER_PORT}`, `Bearer ${TOKEN}`)).resolves.toEqual({ status: 502 });
});

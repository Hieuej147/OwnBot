import { once } from "node:events";
import { type Server, createServer, request } from "node:http";
import { type AddressInfo, connect, createServer as createTcpServer } from "node:net";
import { afterEach, expect, test, vi } from "vitest";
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
function engine(containers: Container[]) {
  return {
    listContainers: vi.fn<DockerEngine["listContainers"]>(async (labels) => containers
      .filter((entry) => Object.entries(labels).every(([key, value]) => entry.labels[key] === value))
      .map(({ name, labels, running }) => ({ name, labels, state: running ? "running" : "exited" }))),
    inspectContainer: vi.fn<DockerEngine["inspectContainer"]>(async (name) => {
      const found = containers.find((entry) => entry.name === name);
      return found ? { instance: name, labels: found.labels, running: found.running, ip: found.ip, networks: { net: found.ip } } : null;
    }),
  };
}

/** The computer: echoes what it receives. The supervisor: the tunnel, which dials the computer for every target. */
async function supervisor(docker: Pick<DockerEngine, "listContainers" | "inspectContainer">) {
  const echo = createTcpServer((socket) => socket.pipe(socket));
  await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve));
  servers.push(echo);
  const dialed: string[] = [];
  const tunnel = createComputerTunnel({
    deployment: "production", token: TOKEN, engine: docker,
    dial: (host, port) => {
      dialed.push(`${host}:${port}`);
      return connect((echo.address() as AddressInfo).port, "127.0.0.1");
    },
  });
  const server: Server = createServer((_request, response) => response.end());
  server.on("connect", tunnel.handle);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  return { server, port: (server.address() as AddressInfo).port, dialed };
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
  const { port, dialed } = await supervisor(engine([computer("ownbot-production-c-1", "172.20.0.2")]));
  await expect(open(port, `172.20.0.2:${COMPUTER_PORT}`, `Bearer ${TOKEN}`)).resolves.toEqual({ status: 200, echoed: "ping" });
  expect(dialed).toEqual([`172.20.0.2:${COMPUTER_PORT}`]);
});

test("the tunnel refuses a missing or wrong token, other ports, names, other deployments, stopped computers and other containers", async () => {
  const { port, dialed } = await supervisor(engine([
    computer("ownbot-production-c-1", "172.20.0.2"),
    computer("ownbot-staging-c-1", "172.20.0.3", { [LABEL.deployment]: "staging" }),
    computer("ownbot-production-c-2", "172.20.0.4", {}, false),
    computer("ownbot-production-p-1", "172.20.0.5", { [LABEL.kind]: "proxy" }),
  ]));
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

test("lookups for cached computer IPs share one list and inspect only the selected container on a hit", async () => {
  const first = computer("ownbot-production-c-1", "172.20.0.2");
  const second = computer("ownbot-production-c-2", "172.20.0.3");
  const docker = engine([first, second]);
  const { port } = await supervisor(docker);
  const auth = `Bearer ${TOKEN}`;
  await expect(open(port, `${first.ip}:${COMPUTER_PORT}`, auth)).resolves.toMatchObject({ status: 200 });

  docker.inspectContainer.mockClear();
  for (const entry of [second, first, second]) {
    await expect(open(port, `${entry.ip}:${COMPUTER_PORT}`, auth)).resolves.toMatchObject({ status: 200 });
  }
  expect(docker.listContainers).toHaveBeenCalledTimes(1);
  expect(docker.inspectContainer.mock.calls).toEqual([[second.name], [first.name], [second.name]]);
});

test("a cache miss refreshes the list and finds a newly started computer", async () => {
  const first = computer("ownbot-production-c-1", "172.20.0.2");
  const second = computer("ownbot-production-c-2", "172.20.0.3", {}, false);
  const docker = engine([first, second]);
  const { port } = await supervisor(docker);
  const auth = `Bearer ${TOKEN}`;
  await expect(open(port, `${first.ip}:${COMPUTER_PORT}`, auth)).resolves.toMatchObject({ status: 200 });

  second.running = true;
  await expect(open(port, `${second.ip}:${COMPUTER_PORT}`, auth)).resolves.toMatchObject({ status: 200 });
  expect(docker.listContainers).toHaveBeenCalledTimes(2);
});

test("a cached computer is refused if it has stopped", async () => {
  const entry = computer("ownbot-production-c-1", "172.20.0.2");
  const docker = engine([entry]);
  const { port, dialed } = await supervisor(docker);
  const target = `${entry.ip}:${COMPUTER_PORT}`;
  const auth = `Bearer ${TOKEN}`;
  await expect(open(port, target, auth)).resolves.toMatchObject({ status: 200 });

  entry.running = false;
  await expect(open(port, target, auth)).resolves.toEqual({ status: 403 });
  expect(dialed).toEqual([target]);
  expect(docker.listContainers).toHaveBeenCalledTimes(1);
});

test("concurrent lookups share an in-flight list refresh", async () => {
  const first = computer("ownbot-production-c-1", "172.20.0.2");
  const second = computer("ownbot-production-c-2", "172.20.0.3");
  const docker = engine([first, second]);
  const list = docker.listContainers.getMockImplementation()!;
  let releaseList!: () => void;
  const listBlocked = new Promise<void>((resolve) => { releaseList = resolve; });
  docker.listContainers.mockImplementation(async (labels) => {
    await listBlocked;
    return list(labels);
  });
  const { server, port } = await supervisor(docker);
  const auth = `Bearer ${TOKEN}`;
  const firstConnect = once(server, "connect");
  const firstResult = open(port, `${first.ip}:${COMPUTER_PORT}`, auth);
  await firstConnect;
  const secondConnect = once(server, "connect");
  const secondResult = open(port, `${second.ip}:${COMPUTER_PORT}`, auth);
  await secondConnect;
  releaseList();

  await expect(Promise.all([firstResult, secondResult])).resolves.toEqual([
    { status: 200, echoed: "ping" },
    { status: 200, echoed: "ping" },
  ]);
  expect(docker.listContainers).toHaveBeenCalledTimes(1);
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

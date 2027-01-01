import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import { chmodSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import type { Duplex } from "node:stream";
import { expect, onTestFinished, test, vi } from "vitest";
import {
  AGENT_STDIO_PLAN_USAGE_HEADER, AGENT_STDIO_PROTOCOL, AgentStdioOutputSchema, authorityPayload, type SandboxAuthority,
} from "../../../packages/contracts/src/sandbox.ts";
import { createAuthorityCheck } from "./authority.ts";
import { createComputerServer } from "./server.ts";
import { readProcesses } from "./shell.ts";

const token = "a".repeat(64);
const sign = (authority: SandboxAuthority) => createHmac("sha256", token).update(authorityPayload(authority)).digest("hex");

vi.mock("node:child_process", { spy: true });

function upgrade(port: number, path: string, headers: Record<string, string>) {
  return new Promise<{ socket: Duplex; head: Buffer; headers: import("node:http").IncomingHttpHeaders }>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, headers: { authorization: `Bearer ${token}`, connection: "Upgrade", ...headers } });
    req.once("upgrade", (res, socket, head) => resolve({ socket, head, headers: res.headers }));
    req.once("response", (res) => { res.resume(); reject(new Error(`Upgrade refused with ${res.statusCode}`)); });
    req.once("error", reject);
    req.end();
  });
}

const fixture = `
  const { spawn } = require("node:child_process");
  const helper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  helper.unref();
  function ready(background) {
    console.log(JSON.stringify({
      pid: process.pid, helper: helper.pid, background, modelUrl: process.env.ANTHROPIC_BASE_URL,
      home: process.env.HOME, path: process.env.PATH, pythonUserBase: process.env.PYTHONUSERBASE,
      npmPrefix: process.env.npm_config_prefix, uvBin: process.env.UV_TOOL_BIN_DIR, tmp: process.env.TMPDIR,
    }));
    process.stdin.pipe(process.stdout);
  }
  if (process.argv.includes("escape")) {
    const server = spawn(process.execPath, ["-e",
      'const http = require("node:http"); const server = http.createServer((_, res) => res.end("still serving")); server.listen(0, "127.0.0.1", () => { process.send(server.address().port); process.disconnect(); });'
    ], { detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"] });
    server.once("message", (port) => ready({ pid: server.pid, port }));
    server.unref();
  } else ready(null);
`;

test.each(["exit", "cancel"])("a CLI %s leaves its background server and computer available for the next session", async (stop) => {
  const botId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const retire = vi.fn();
  const fixturePids = new Set<number>();
  const sockets = new Set<Duplex>();
  const strays = () => readProcesses().filter(({ pid, state }) => fixturePids.has(pid) && state !== "Z").map(({ pid }) => pid);
  // An executable file like the real CLI, so gateway launch flags placed before the session arguments reach it.
  const fixtureDir = mkdtempSync(join(tmpdir(), "ownbot-cli-fixture-"));
  onTestFinished(() => rmSync(fixtureDir, { recursive: true, force: true }));
  const cli = join(fixtureDir, "claude");
  writeFileSync(cli, `#!${process.execPath}\n${fixture}`);
  chmodSync(cli, 0o755);
  const server = createComputerServer({
    token, sessionCapacity: 2, strays,
    health: () => ({ ready: true, guard: true, offline: true, proxy: true, workspace: true }),
    checkAuthority: createAuthorityCheck({ token, botId, generation: 1 }),
    workspace: {
      verifyNativePath: () => {},
      openDirectory: () => openSync(import.meta.dirname, "r"),
      download: () => ({ stream: null, size: 0 }),
      list: () => ({ entries: [], truncated: false }),
      read: () => ({ content: "", truncated: false }), write: () => ({ bytes: 0 }),
      writeRaw: async () => ({ bytes: 0 }),
    },
    retire, agent: { catalog: new Map([["claude", {
      command: cli, args: [], env: { HOME: "/opt/ownbot/provider-home" }, modelGateway: true,
    }]]) },
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => {
    for (const socket of sockets) socket.destroy();
    for (const pid of strays()) {
      try { process.kill(pid, "SIGKILL"); } catch { /* already exited */ }
    }
    server.close();
  });
  const port = (server.address() as AddressInfo).port;
  const authorization = `Bearer ${token}`;
  const post = (path: string, authority: SandboxAuthority) => fetch(`http://127.0.0.1:${port}${path}`, {
    method: "POST", headers: { authorization }, body: JSON.stringify({ authority, signature: sign(authority), path: "fixture.txt", maxBytes: 64 }),
  });
  const open = async (escape: boolean) => {
    const authority: SandboxAuthority = {
      userId, botId, generation: 1, fence: 2, runId: crypto.randomUUID(), sessionId: crypto.randomUUID(),
      operationId: crypto.randomUUID(), issuedAt: Date.now(), expiresAt: Date.now() + 15_000,
    };
    const { socket, headers } = await upgrade(port, "/agent/stdio", { upgrade: AGENT_STDIO_PROTOCOL });
    // The worker sends plan usage headers only to a computer that says it accepts them.
    expect(headers[AGENT_STDIO_PLAN_USAGE_HEADER]).toBe("1");
    sockets.add(socket);
    const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
    const output = async () => {
      const next = await lines.next();
      if (next.done) throw new Error("Stream closed before its expected frame");
      return AgentStdioOutputSchema.parse(JSON.parse(next.value));
    };
    const send = (frame: object) => socket.write(`${JSON.stringify(frame)}\n`);
    send({ authority, signature: sign(authority), profile: "claude", modelGateway: "shared", args: [escape ? "escape" : "keep"] });
    let first = "";
    while (!first.includes("\n")) {
      const frame = await output();
      if (frame.type !== "stdout") throw new Error(`Unexpected startup frame ${frame.type}`);
      first += Buffer.from(frame.data, "base64").toString("utf8");
    }
    const processIds = JSON.parse(first) as {
      pid: number; helper: number; background: { pid: number; port: number } | null; modelUrl: string;
    };
    fixturePids.add(processIds.pid);
    fixturePids.add(processIds.helper);
    if (processIds.background) fixturePids.add(processIds.background.pid);
    const renew = async (change?: Partial<SandboxAuthority>) => {
      const next = { ...authority, operationId: crypto.randomUUID(), issuedAt: Date.now(), expiresAt: Date.now() + 30_000, ...change };
      send({ type: "renew_authority", authority: next, signature: sign(next) });
      return output();
    };
    return { authority, output, send, renew, socket, ...processIds };
  };
  const [first, second] = await Promise.all([open(true), open(false)]);
  expect(first).toMatchObject({
    home: "/opt/ownbot/provider-home", path: "/usr/local/bin:/usr/bin:/bin:/workspace/.local/bin",
    pythonUserBase: "/workspace/.local", npmPrefix: "/workspace/.local", uvBin: "/workspace/.local/bin", tmp: "/workspace/.cache/tmp",
  });
  await expect(first.renew({ sessionId: second.authority.sessionId })).resolves.toMatchObject({ accepted: false });
  await expect(first.renew()).resolves.toMatchObject({ accepted: true });
  await expect(second.renew()).resolves.toMatchObject({ accepted: true });
  const read = (change?: Partial<SandboxAuthority>) => post("/files/read-raw", { ...second.authority, operationId: crypto.randomUUID(), ...change });
  expect((await read()).status).toBe(200);
  expect((await read({ sessionId: first.authority.sessionId })).status).toBe(409);
  expect((await read({ fence: 1 })).status).toBe(403);
  expect(await (await fetch(`http://127.0.0.1:${port}/jobs/activity`, { headers: { authorization } })).json()).toEqual({ active: true });
  expect(first.background).not.toBeNull();
  const backgroundUrl = `http://127.0.0.1:${first.background!.port}`;
  const modelEndpoint = `${first.modelUrl}/oauth/token`;
  const modelResponse = await fetch(modelEndpoint, { method: "POST" });
  expect(modelResponse.status).toBe(200);
  await modelResponse.arrayBuffer();

  if (stop === "exit") first.send({ type: "eof" });
  else first.socket.end();
  await expect(first.output()).resolves.toMatchObject({ type: "exit", clean: true });
  expect(strays()).not.toContain(first.helper);
  await expect(fetch(modelEndpoint, { method: "POST" })).rejects.toThrow();
  expect((await post("/files/read-raw", first.authority)).status).toBe(403);
  second.send({ type: "stdin", data: Buffer.from("peer still works\n").toString("base64") });
  await expect(second.output()).resolves.toMatchObject({ type: "stdout", data: Buffer.from("peer still works\n").toString("base64") });
  second.send({ type: "eof" });
  await expect(second.output()).resolves.toMatchObject({ type: "exit", code: 0, clean: true });
  expect(await (await fetch(`http://127.0.0.1:${port}/jobs/activity`, { headers: { authorization } })).json()).toEqual({ active: false });

  const operation = { ...first.authority, sessionId: crypto.randomUUID(), operationId: crypto.randomUUID(), runId: crypto.randomUUID() };
  const command = await fetch(`http://127.0.0.1:${port}/exec`, {
    method: "POST", headers: { authorization },
    body: JSON.stringify({ authority: operation, signature: sign(operation), command: "printf operation", timeoutMs: 1000 }),
  });
  expect(command.status).toBe(200);
  expect((await command.text()).trim().split("\n").map((line) => JSON.parse(line))).toMatchObject([
    { type: "stdout", data: "operation" }, { type: "exit", code: 0, clean: true },
  ]);

  const next = await open(false);
  expect(next.modelUrl.split("/").at(-1)).not.toBe(first.modelUrl.split("/").at(-1));
  next.send({ type: "eof" });
  await expect(next.output()).resolves.toMatchObject({ type: "exit", code: 0, clean: true });
  expect(await (await fetch(backgroundUrl)).text()).toBe("still serving");
  expect(retire).not.toHaveBeenCalled();
});

test("desktop loss closes an attached terminal and a waiting CLI succeeds on the replacement", async () => {
  const botId = crypto.randomUUID();
  let retirement!: () => void;
  const retired = new Promise<void>((resolve) => { retirement = resolve; });
  const retire = vi.fn(retirement);
  let loseDesktop!: () => void;
  const computer = (generation: number) => createComputerServer({
    token, strays: () => [], retire, terminalCwd: import.meta.dirname,
    health: () => ({ ready: true, guard: true, offline: true, proxy: true, workspace: true }),
    checkAuthority: createAuthorityCheck({ token, botId, generation }),
    workspace: {
      verifyNativePath: () => {},
      openDirectory: () => openSync(import.meta.dirname, "r"),
      download: () => ({ stream: null, size: 0 }),
      list: () => ({ entries: [], truncated: false }),
      read: () => ({ content: "", truncated: false }), write: () => ({ bytes: 0 }),
      writeRaw: async () => ({ bytes: 0 }),
    },
    desktop: { screen: () => undefined, attach: async () => true, onLost: (listener) => { loseDesktop = listener; } },
    agent: { catalog: new Map([["echo", { command: process.execPath, args: ["-e", "process.stdin.pipe(process.stdout)"], env: {} }]]) },
  });
  const listen = async (server: ReturnType<typeof createComputerServer>) => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => { server.close(); });
    return (server.address() as AddressInfo).port;
  };
  const port = await listen(computer(1));
  const authorization = `Bearer ${token}`;
  const open = async (target: number, generation: number) => {
    const authority: SandboxAuthority = {
      userId: crypto.randomUUID(), botId, generation, fence: 2, runId: crypto.randomUUID(), sessionId: crypto.randomUUID(),
      operationId: crypto.randomUUID(), issuedAt: Date.now(), expiresAt: Date.now() + 15_000,
    };
    const { socket } = await upgrade(target, "/agent/stdio", { upgrade: AGENT_STDIO_PROTOCOL });
    onTestFinished(() => { socket.destroy(); });
    const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
    const output = async () => AgentStdioOutputSchema.parse(JSON.parse((await lines.next()).value as string));
    const send = (frame: object) => socket.write(`${JSON.stringify(frame)}\n`);
    send({ authority, signature: sign(authority), profile: "echo" });
    return {
      async echo(text: string) {
        send({ type: "stdin", data: Buffer.from(text).toString("base64") });
        await expect(output()).resolves.toEqual({ type: "stdout", data: Buffer.from(text).toString("base64") });
      },
      async finish() {
        send({ type: "eof" });
        await expect(output()).resolves.toMatchObject({ type: "exit", code: 0 });
      },
    };
  };
  const first = await open(port, 1);
  await first.echo("before\n");

  const uid = vi.spyOn(process, "getuid").mockReturnValue(1000);
  const gid = vi.spyOn(process, "getgid").mockReturnValue(1000);
  // Keep the real WebSocket and substitute a bridge that works under any test UID.
  vi.mocked(spawn).mockImplementationOnce(() => spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "pipe", "ignore"] }));
  const terminal = await upgrade(port, "/v1/terminal", {
    upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
  }).finally(() => { uid.mockRestore(); gid.mockRestore(); });
  onTestFinished(() => { terminal.socket.destroy(); });
  const terminalFrames = [terminal.head];
  terminal.socket.on("data", (chunk: Buffer) => terminalFrames.push(chunk));
  const terminalEnded = once(terminal.socket, "end");

  loseDesktop();
  await terminalEnded;
  expect(Buffer.concat(terminalFrames).toString()).toContain("Computer is retiring");
  expect(await (await fetch(`http://127.0.0.1:${port}/jobs/activity`, { headers: { authorization } })).json())
    .toEqual({ active: true, retiring: true });
  await expect(upgrade(port, "/agent/stdio", { upgrade: AGENT_STDIO_PROTOCOL })).rejects.toThrow("Upgrade refused with 409");
  await first.echo("still running\n");
  expect(retire).not.toHaveBeenCalled();

  const waiting = retired.then(async () => open(await listen(computer(2)), 2));
  const [, next] = await Promise.all([first.finish(), waiting]);
  expect(retire).toHaveBeenCalledOnce();
  await next.echo("running on the replacement\n");
  await next.finish();
});

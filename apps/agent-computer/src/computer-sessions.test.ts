import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import { openSync } from "node:fs";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import type { Duplex } from "node:stream";
import { expect, onTestFinished, test, vi } from "vitest";
import {
  AGENT_STDIO_PROTOCOL, AgentStdioOutputSchema, authorityPayload, type SandboxAuthority,
} from "../../../packages/contracts/src/sandbox.ts";
import { createAuthorityCheck } from "./authority.ts";
import { createComputerServer } from "./server.ts";
import { readProcesses } from "./shell.ts";

const token = "a".repeat(64);
const sign = (authority: SandboxAuthority) => createHmac("sha256", token).update(authorityPayload(authority)).digest("hex");

vi.mock("node:child_process", { spy: true });

// The intermediate child exits before the CLI reports its escaped descendant.
const fixture = `
  const { spawn, spawnSync } = require("node:child_process");
  const fork = 'const c = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" }); console.log(c.pid); c.unref()';
  const orphan = process.argv[1] === "escape" ? Number(spawnSync(process.execPath, ["-e", fork]).stdout) : null;
  const helper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  helper.unref();
  console.log(JSON.stringify({
    pid: process.pid, helper: helper.pid, orphan,
    home: process.env.HOME, path: process.env.PATH, pythonUserBase: process.env.PYTHONUSERBASE,
    npmPrefix: process.env.npm_config_prefix, uvBin: process.env.UV_TOOL_BIN_DIR, tmp: process.env.TMPDIR,
  }));
  process.stdin.pipe(process.stdout);
`;

test("a dirty CLI exit retires with a terminal attached and the next session runs on a fresh computer", async () => {
  const botId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  let retirement!: () => void;
  const retired = new Promise<void>((resolve) => { retirement = resolve; });
  const retire = vi.fn(retirement);
  const fixturePids = new Set<number>();
  const sockets = new Set<Duplex>();
  const strays = () => readProcesses().filter(({ pid, state }) => fixturePids.has(pid) && state !== "Z").map(({ pid }) => pid);
  const computer = (generation: number) => createComputerServer({
    token, sessionCapacity: 2, strays: generation === 1 ? strays : () => strays().filter((pid) => !oldPids.has(pid)),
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
    retire, terminalCwd: import.meta.dirname, agent: { catalog: new Map([["fixture", {
      command: process.execPath, args: ["-e", fixture], env: { HOME: "/opt/ownbot/provider-home" },
    }]]) },
  });
  const oldPids = new Set<number>();
  const server = computer(1);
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
  const upgrade = (port: number, path: string, headers: Record<string, string>) => new Promise<{ socket: Duplex; head: Buffer }>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, headers: { authorization, connection: "Upgrade", ...headers } });
    req.once("upgrade", (_res, socket, head) => {
      sockets.add(socket);
      resolve({ socket, head });
    });
    req.once("response", (res) => { res.resume(); reject(new Error(`Upgrade refused with ${res.statusCode}`)); });
    req.once("error", reject);
    req.end();
  });
  const open = async (escape: boolean, generation = 1, target = port) => {
    const authority: SandboxAuthority = {
      userId, botId, generation, fence: 2, runId: crypto.randomUUID(), sessionId: crypto.randomUUID(),
      operationId: crypto.randomUUID(), issuedAt: Date.now(), expiresAt: Date.now() + 15_000,
    };
    const { socket } = await upgrade(target, "/agent/stdio", { upgrade: AGENT_STDIO_PROTOCOL });
    const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
    const output = async () => {
      const next = await lines.next();
      if (next.done) throw new Error("Stream closed before its expected frame");
      return AgentStdioOutputSchema.parse(JSON.parse(next.value));
    };
    const send = (frame: object) => socket.write(`${JSON.stringify(frame)}\n`);
    send({ authority, signature: sign(authority), profile: "fixture", args: [escape ? "escape" : "keep"] });
    let first = "";
    while (!first.includes("\n")) {
      const frame = await output();
      if (frame.type !== "stdout") throw new Error(`Unexpected startup frame ${frame.type}`);
      first += Buffer.from(frame.data, "base64").toString("utf8");
    }
    const processIds = JSON.parse(first) as { pid: number; helper: number; orphan: number | null };
    fixturePids.add(processIds.pid);
    fixturePids.add(processIds.helper);
    if (processIds.orphan) fixturePids.add(processIds.orphan);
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
  const operation = { ...first.authority, sessionId: crypto.randomUUID(), operationId: crypto.randomUUID(), runId: crypto.randomUUID() };
  const command = await fetch(`http://127.0.0.1:${port}/exec`, {
    method: "POST", headers: { authorization },
    body: JSON.stringify({ authority: operation, signature: sign(operation), command: "printf operation", timeoutMs: 1000 }),
  });
  expect(command.status).toBe(200);
  expect((await command.text()).trim().split("\n").map((line) => JSON.parse(line))).toMatchObject([
    { type: "stdout", data: "operation" }, { type: "exit", code: 0, clean: true },
  ]);

  process.kill(first.pid, "SIGTERM");
  await expect(first.output()).resolves.toMatchObject({ type: "exit", clean: true });
  expect(strays()).not.toContain(first.helper);
  expect(strays()).toEqual(expect.arrayContaining([first.orphan, second.pid, second.helper]));
  expect(retire).not.toHaveBeenCalled();
  second.send({ type: "stdin", data: Buffer.from("peer still works\n").toString("base64") });
  await expect(second.output()).resolves.toMatchObject({ type: "stdout", data: Buffer.from("peer still works\n").toString("base64") });
  const uid = vi.spyOn(process, "getuid").mockReturnValue(1000);
  const gid = vi.spyOn(process, "getgid").mockReturnValue(1000);
  // Keep the real WebSocket and substitute a bridge that works under any test UID.
  vi.mocked(spawn).mockImplementationOnce(() => spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "pipe", "ignore"] }));
  const kill = vi.spyOn(process, "kill");
  onTestFinished(() => { vi.restoreAllMocks(); });
  const terminal = await upgrade(port, "/v1/terminal", {
    upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
  }).finally(() => { uid.mockRestore(); gid.mockRestore(); });
  const terminalFrames = [terminal.head];
  terminal.socket.on("data", (chunk: Buffer) => terminalFrames.push(chunk));
  const terminalEnded = once(terminal.socket, "end");
  const agentEnded = once(second.socket, "end");

  process.kill(second.pid, "SIGTERM");
  await expect(second.output()).resolves.toMatchObject({ type: "exit", clean: false });
  await agentEnded;
  expect(await (await fetch(`http://127.0.0.1:${port}/jobs/activity`, { headers: { authorization } })).json())
    .toMatchObject({ retiring: true });
  await terminalEnded;
  expect(Buffer.concat(terminalFrames).toString()).toContain("Computer is retiring");
  await retired;
  expect(retire).toHaveBeenCalledOnce();
  expect(kill).toHaveBeenCalledWith(first.orphan, "SIGKILL");
  await expect(open(false)).rejects.toThrow("Upgrade refused with 409");

  for (const pid of fixturePids) oldPids.add(pid);
  const replacement = computer(2);
  await new Promise<void>((resolve) => replacement.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => { replacement.close(); });
  const next = await open(false, 2, (replacement.address() as AddressInfo).port);
  next.send({ type: "eof" });
  await expect(next.output()).resolves.toMatchObject({ type: "exit", clean: true });
});

test("a desktop that never attaches retires the computer only after the running CLI session ends", async () => {
  const botId = crypto.randomUUID();
  let retirement!: () => void;
  const retired = new Promise<void>((resolve) => { retirement = resolve; });
  const retire = vi.fn(retirement);
  const server = createComputerServer({
    token, strays: () => [], retire,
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
    desktop: { screen: () => undefined, attach: async () => false },
    agent: { catalog: new Map([["echo", { command: process.execPath, args: ["-e", "process.stdin.pipe(process.stdout)"], env: {} }]]) },
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => { server.close(); });
  const port = (server.address() as AddressInfo).port;
  const authorization = `Bearer ${token}`;
  const authority: SandboxAuthority = {
    userId: crypto.randomUUID(), botId, generation: 1, fence: 2, runId: crypto.randomUUID(), sessionId: crypto.randomUUID(),
    operationId: crypto.randomUUID(), issuedAt: Date.now(), expiresAt: Date.now() + 15_000,
  };
  const socket = await new Promise<Duplex>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path: "/agent/stdio", headers: { authorization, upgrade: AGENT_STDIO_PROTOCOL, connection: "Upgrade" } });
    req.once("upgrade", (_res, stream) => resolve(stream));
    req.once("response", (res) => { res.resume(); reject(new Error(`Upgrade refused with ${res.statusCode}`)); });
    req.once("error", reject);
    req.end();
  });
  onTestFinished(() => { socket.destroy(); });
  const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
  const output = async () => AgentStdioOutputSchema.parse(JSON.parse((await lines.next()).value as string));
  const send = (frame: object) => socket.write(`${JSON.stringify(frame)}\n`);
  const echo = async (text: string) => {
    send({ type: "stdin", data: Buffer.from(text).toString("base64") });
    await expect(output()).resolves.toEqual({ type: "stdout", data: Buffer.from(text).toString("base64") });
  };
  send({ authority, signature: sign(authority), profile: "echo" });
  await echo("before\n");

  const attach = await fetch(`http://127.0.0.1:${port}/v1/desktop/attach`, { method: "POST", headers: { authorization } });
  expect(attach.status).toBe(503);
  await echo("still running\n");
  expect(retire).not.toHaveBeenCalled();

  send({ type: "eof" });
  await expect(output()).resolves.toMatchObject({ type: "exit", code: 0 });
  await retired;
  expect(retire).toHaveBeenCalledOnce();
});

import { once } from "node:events";
import { constants, openSync } from "node:fs";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { expect, test, vi } from "vitest";
import type { ActionPermit, SandboxContext } from "@ownbot/adapter-kit";
import { DockerSandboxProvider } from "@ownbot/adapters";
import { AGENT_STDIO_PROTOCOL, readAgentStdioLines } from "@ownbot/contracts";
import { createAuthorityCheck } from "../../../apps/agent-computer/src/authority.ts";
import { agentCatalog } from "../../../apps/agent-computer/src/agent-stdio.ts";
import { createComputerServer } from "../../../apps/agent-computer/src/server.ts";

const token = "c".repeat(64);
const permit = {} as ActionPermit;

test("an older computer upgrade offers no renewal and receives only the original input frames", async () => {
  const input: unknown[] = [];
  const server = createServer();
  server.on("upgrade", (_request, socket) => {
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: ${AGENT_STDIO_PROTOCOL}\r\n\r\n`);
    void (async () => {
      for await (const frame of readAgentStdioLines(socket)) {
        input.push(frame);
        if (input.length === 2) {
          socket.end(`${JSON.stringify({ type: "exit", code: 0, clean: true })}\n`);
          break;
        }
      }
    })().catch(() => socket.destroy());
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const endpoint = { host: "127.0.0.1", port: (server.address() as AddressInfo).port };
  const provider = new DockerSandboxProvider({
    supervisorUrl: "http://127.0.0.1:4300", supervisorToken: "s".repeat(40),
    fetch: async () => Response.json({ providerRef: "computer", generation: 1, endpoint, token, specHash: "a".repeat(64), fresh: true }),
  });
  const userId = crypto.randomUUID();
  const botId = crypto.randomUUID();
  const context: SandboxContext = { userId, botId, signal: new AbortController().signal, authority: {
    userId, botId, generation: 1, fence: 1, operationId: crypto.randomUUID(), runId: crypto.randomUUID(),
    issuedAt: Date.now(), expiresAt: Date.now() + 1_000,
  } };
  let session: Awaited<ReturnType<typeof provider.openAgentStdio>> | undefined;
  try {
    const ref = await provider.provision({ botId, ownerKey: "e".repeat(64), generation: 1, fence: 1, egress: { revision: 0, hosts: [] } }, permit, context);
    session = await provider.openAgentStdio(ref, { profile: "fake" }, permit, context);
    expect(session.renewAuthority).toBeUndefined();
    await session.closeStdin();
    expect(await session.events[Symbol.asyncIterator]().next()).toMatchObject({ value: { type: "exit", code: 0 } });
    expect(input).toEqual([expect.objectContaining({ profile: "fake", authority: context.authority }), { type: "eof" }]);
  } finally {
    session?.stop();
    server.close();
  }
});

test("agent stdio survives its initial authority with a renewal, refuses another bot and kills the process on Stop", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const botId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const stop = new AbortController();
  const context = (bot: string, signal = stop.signal): SandboxContext => ({
    botId: bot, userId, signal,
    authority: {
      botId: bot, userId, generation: 1, fence: 1, operationId: crypto.randomUUID(),
      runId: crypto.randomUUID(), issuedAt: Date.now(), expiresAt: Date.now() + 1_000,
    },
  });
  const server = createComputerServer({
    token,
    checkAuthority: createAuthorityCheck({ token, botId, generation: 1 }),
    health: () => ({ ready: true, guard: true, offline: true, proxy: true, workspace: true }),
    workspace: {
      verifyNativePath: () => { throw new Error("unexpected path check"); },
      openDirectory: () => openSync(import.meta.dirname, constants.O_RDONLY | constants.O_DIRECTORY),
      read: () => { throw new Error("unexpected read"); },
      write: () => { throw new Error("unexpected write"); },
      writeRaw: async () => { throw new Error("unexpected raw write"); },
      list: () => { throw new Error("unexpected list"); },
      download: () => { throw new Error("unexpected download"); },
    },
    agent: {
      catalog: new Map([["fake", {
        command: process.execPath,
        args: ["-e", "process.stderr.write(String(process.pid)); process.stdin.on('data', data => process.stdout.write(data));"],
      }]]),
    },
    retire: () => { throw new Error("unexpected retirement"); },
  });
  // The computer closes a session's socket only after its CLI has exited and been cleaned up.
  const upgrades: Duplex[] = [];
  server.on("upgrade", (_request, socket: Duplex) => { upgrades.push(socket); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  const endpoint = { host: "127.0.0.1", port };
  const provider = new DockerSandboxProvider({
    supervisorUrl: "http://127.0.0.1:4300",
    supervisorToken: "s".repeat(40),
    fetch: async (_url, init) => {
      expect(JSON.parse(String(init?.body))).toMatchObject({ profile: "agent" });
      return Response.json({ providerRef: "computer", generation: 1, endpoint, token, specHash: "a".repeat(64), fresh: true });
    },
  });
  let session: Awaited<ReturnType<typeof provider.openAgentStdio>> | undefined;
  try {
    const wrongToken = await new Promise<number | undefined>((resolve, reject) => {
      const req = request({
        hostname: endpoint.host, port, path: "/agent/stdio",
        headers: { authorization: `Bearer ${"d".repeat(64)}`, connection: "Upgrade", upgrade: AGENT_STDIO_PROTOCOL },
      }, (res) => { res.resume(); resolve(res.statusCode); });
      req.on("error", reject).end();
    });
    expect(wrongToken).toBe(401);

    const current = context(botId);
    const ref = await provider.provision({ botId, ownerKey: "e".repeat(64), fence: 1, generation: 1, egress: { revision: 0, hosts: [] }, profile: "agent" }, permit, current);
    const foreign = await provider.openAgentStdio(ref, { profile: "fake" }, permit, context(crypto.randomUUID()));
    await expect(foreign.events[Symbol.asyncIterator]().next()).rejects.toMatchObject({ code: "authority_refused" });

    session = await provider.openAgentStdio(ref, { profile: "fake" }, permit, current);
    const events = session.events[Symbol.asyncIterator]();
    const first = await events.next();
    expect(first.value?.type).toBe("stderr");
    const pid = Number(Buffer.from(first.value.data, "base64").toString());
    expect(pid).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(500);
    expect(session.renewAuthority).toBeTypeOf("function");
    // Keep consuming frames while the adapter waits for the computer's acknowledgement.
    const echo = events.next();
    expect(await session.renewAuthority!({
      ...current.authority, issuedAt: Date.now(), expiresAt: Date.now() + 1_000, operationId: crypto.randomUUID(),
    })).toBe(true);
    await vi.advanceTimersByTimeAsync(501);
    await session.writeStdin(Buffer.from("Xin chào"));
    expect(await echo).toMatchObject({ value: { type: "stdout", data: Buffer.from("Xin chào").toString("base64") } });
    stop.abort();
    const sessionSocket = upgrades.at(-1)!;
    if (!sessionSocket.destroyed) await once(sessionSocket, "close");
    expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
    // Stop still waits for the computer to confirm the CLI session is cleaned up.
    expect(await events.next()).toMatchObject({ value: { type: "exit", clean: true } });
  } finally {
    session?.stop();
    server.close();
    vi.useRealTimers();
  }
});

test("a renewed session gets a new output allowance", async () => {
  const botId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const partBytes = 20 * 1024 * 1024;
  const script = `const part = Buffer.alloc(${partBytes}, 65); process.stdout.write(part); process.stdin.once("data", () => process.stdout.write(part, () => process.exit(0)))`;
  const unexpected = () => { throw new Error("unexpected workspace call"); };
  const server = createComputerServer({
    token,
    checkAuthority: createAuthorityCheck({ token, botId, generation: 1 }),
    health: () => ({ ready: true, guard: true, offline: true, proxy: true, workspace: true }),
    workspace: {
      verifyNativePath: unexpected,
      openDirectory: () => openSync(import.meta.dirname, constants.O_RDONLY | constants.O_DIRECTORY),
      read: unexpected, write: unexpected, writeRaw: unexpected, list: unexpected, download: unexpected,
    },
    agent: { catalog: new Map([["fake", { command: process.execPath, args: ["-e", script] }]]) },
    retire: unexpected,
    strays: () => [],
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const endpoint = { host: "127.0.0.1", port: (server.address() as AddressInfo).port };
  const provider = new DockerSandboxProvider({
    supervisorUrl: "http://127.0.0.1:4300", supervisorToken: "s".repeat(40),
    fetch: async () => Response.json({ providerRef: "computer", generation: 1, endpoint, token, specHash: "a".repeat(64), fresh: true }),
  });
  const context: SandboxContext = { userId, botId, signal: new AbortController().signal, authority: {
    userId, botId, generation: 1, fence: 1, operationId: crypto.randomUUID(), runId: crypto.randomUUID(),
    issuedAt: Date.now(), expiresAt: Date.now() + 60_000,
  } };
  let session: Awaited<ReturnType<typeof provider.openAgentStdio>> | undefined;
  try {
    const ref = await provider.provision({ botId, ownerKey: "e".repeat(64), generation: 1, fence: 1, egress: { revision: 0, hosts: [] }, profile: "agent" }, permit, context);
    const live = session = await provider.openAgentStdio(ref, { profile: "fake" }, permit, context);
    let received = 0;
    let renewed: Promise<boolean> | undefined;
    const exits: unknown[] = [];
    for await (const event of live.events) {
      if (event.type === "exit") exits.push(event);
      if (event.type !== "stdout") continue;
      received += Buffer.from(event.data, "base64").length;
      // The loop keeps reading, so the acknowledgement arrives while the renewal is pending.
      if (received === partBytes) {
        renewed = live.renewAuthority!({ ...context.authority, expiresAt: context.authority.expiresAt + 1_000, operationId: crypto.randomUUID() })
          .then(async (accepted) => { await live.writeStdin(Buffer.from("x")); return accepted; });
      }
    }
    expect(await renewed).toBe(true);
    expect(received).toBe(2 * partBytes);
    expect(exits).toMatchObject([{ type: "exit", code: 0, clean: true }]);
  } finally {
    session?.stop();
    server.close();
  }
});

test("a provider computer starts its locked CLI with the adapter's arguments, the provider's settings and the jailed shell only", () => {
  const base = new Map([["ownbot-test-agent", { command: "/bin/cat", args: [] }]]);
  expect(agentCatalog(base, {})).toBe(base);
  const settings = { OWNBOT_AGENT_PROVIDER: "claude", OWNBOT_AGENT_ENTRY: "/opt/ownbot/provider-runtime/claude", OWNBOT_AGENT_ENV: JSON.stringify(["HOME=/opt/ownbot/provider-home", "DISABLE_TELEMETRY=1"]), OWNBOT_AGENT_KEY_ENV: "ANTHROPIC_API_KEY" };
  expect(agentCatalog(base, settings).get("claude")).toEqual({ command: "/opt/ownbot/provider-runtime/claude", args: [], env: { HOME: "/opt/ownbot/provider-home", DISABLE_TELEMETRY: "1", CLAUDE_CODE_SHELL: "/opt/ownbot/bin/jailed-bash" }, keyEnv: "ANTHROPIC_API_KEY" });
  for (const broken of [{ OWNBOT_AGENT_ENTRY: "/workspace/claude" }, { OWNBOT_AGENT_ENTRY: "/opt/ownbot/provider-runtime/../bin/sh" }, { OWNBOT_AGENT_ENV: JSON.stringify(["lower=1"]) }, { OWNBOT_AGENT_KEY_ENV: "BAD KEY" }]) {
    expect(() => agentCatalog(base, { ...settings, ...broken })).toThrow(/invalid agent provider settings/);
  }
});

test.each([
  ["natural exit", process.execPath, "process.stdout.write(JSON.stringify({ argv: process.argv.slice(1), home: process.env.HOME, secret: process.env.DATABASE_URL ?? null, flag: process.env.FAKE_FLAG }))", { code: 0 }],
  ["nonzero exit", process.execPath, "process.exitCode = 23", { code: 23 }],
  ["signal", process.execPath, "process.kill(process.pid, 'SIGTERM')", { code: null, signal: 15 }],
  ["missing executable", "/nonexistent-ownbot-test-cli", "", { code: null, failure: "spawn_failed" }],
  ["output limit", process.execPath, "process.stdin.resume(); process.stderr.write(Buffer.alloc(33 * 1024 * 1024, 65))", { code: null, failure: "output_limit" }],
] as const)("agent stdio delivers the terminal frame on %s", async (scenario, command, script, termination) => {
  const botId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const server = createComputerServer({
    token,
    checkAuthority: createAuthorityCheck({ token, botId, generation: 1 }),
    health: () => ({ ready: true, guard: true, offline: true, proxy: true, workspace: true }),
    workspace: {
      verifyNativePath: () => { throw new Error("unexpected path check"); },
      openDirectory: () => openSync(import.meta.dirname, constants.O_RDONLY | constants.O_DIRECTORY),
      read: () => { throw new Error("unexpected read"); },
      write: () => { throw new Error("unexpected write"); },
      writeRaw: async () => { throw new Error("unexpected raw write"); },
      list: () => { throw new Error("unexpected list"); },
      download: () => { throw new Error("unexpected download"); },
    },
    agent: {
      catalog: new Map([["fake", {
        command, args: ["-e", script, "--"],
        env: { HOME: "/opt/ownbot/provider-home", FAKE_FLAG: "on" },
      }]]),
    },
    retire: () => { throw new Error("unexpected retirement"); },
    strays: () => [],
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const endpoint = { host: "127.0.0.1", port: (server.address() as AddressInfo).port };
  const provider = new DockerSandboxProvider({
    supervisorUrl: "http://127.0.0.1:4300", supervisorToken: "s".repeat(40),
    fetch: async (_url, init) => {
      expect(JSON.parse(String(init?.body))).toMatchObject({ profile: "agent", agentProvider: "claude" });
      return Response.json({ providerRef: "computer", generation: 1, endpoint, token, specHash: "a".repeat(64), fresh: true });
    },
  });
  const context: SandboxContext = {
    botId, userId, signal: new AbortController().signal,
    authority: { botId, userId, generation: 1, fence: 1, operationId: crypto.randomUUID(), runId: crypto.randomUUID(), issuedAt: Date.now(), expiresAt: Date.now() + 60_000 },
  };
  process.env.DATABASE_URL ??= "postgres://worker-only";
  try {
    const ref = await provider.provision({ botId, ownerKey: "e".repeat(64), fence: 1, generation: 1, egress: { revision: 1, hosts: [] }, profile: "agent", agentProvider: "claude" }, permit, context);
    const session = await provider.openAgentStdio(ref, { profile: "fake", args: ["--resume=abc", "two words"] }, permit, context);
    let output = "";
    const exits: unknown[] = [];
    for await (const event of session.events) {
      if (event.type === "stdout") output += Buffer.from(event.data, "base64").toString();
      if (event.type === "exit") exits.push(event);
    }
    expect(exits).toMatchObject([{ type: "exit", clean: true, ...termination }]);
    if (scenario === "natural exit") {
      expect(JSON.parse(output)).toEqual({ argv: ["--resume=abc", "two words"], home: "/opt/ownbot/provider-home", secret: null, flag: "on" });
    }
  } finally {
    server.close();
  }
});

import { createHmac } from "node:crypto";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import { type AddressInfo, connect as netConnect } from "node:net";
import { type Duplex, Readable } from "node:stream";
import { afterEach, describe, expect, test } from "vitest";
import { type ActionPermit, type AgentStdioLaunch, type ComputerRef, type SandboxContext, type SandboxProvider, SandboxRequestError, SandboxUnavailableError } from "@ownbot/adapter-kit";
import { AGENT_STDIO_PLAN_USAGE_HEADER, AGENT_STDIO_PROTOCOL, type SandboxAuthority, authorityPayload } from "@ownbot/adapter-kit";
import { PROVIDER_RUN_ERROR_MESSAGES } from "../../contracts/src/event-log.ts";
import { DockerSandboxProvider, isLoopbackHttpUrl } from "./docker-sandbox.ts";
import { FakeSandboxProvider } from "./fake-sandbox.ts";
import { NoneSandboxProvider } from "./none-sandbox.ts";
import { createSandboxProvider, readSandboxSettings } from "./sandbox-factory.ts";

const permit = { auditId: "audit" } as unknown as ActionPermit;
const BOT = "11111111-1111-4111-8111-111111111111";
const EGRESS = { revision: 2, hosts: ["api.example.com"] };
const USER = "22222222-2222-4222-8222-222222222222";
const SUPERVISOR_TOKEN = "s".repeat(40);
const COMPUTER_TOKEN = "c".repeat(64);

const authority = (): SandboxAuthority => ({
  userId: USER, botId: BOT, runId: "33333333-3333-4333-8333-333333333333", generation: 1, fence: 1,
  operationId: crypto.randomUUID(), issuedAt: Date.now(), expiresAt: Date.now() + 60_000,
});
const context = (): SandboxContext => ({ userId: USER, botId: BOT, signal: new AbortController().signal, authority: authority() });

type Handler = (request: IncomingMessage, body: string, response: ServerResponse) => void;
const servers: Array<{ close(): void }> = [];
afterEach(() => servers.splice(0).forEach((server) => server.close()));

/** A loopback HTTP emulator: the supervisor and the computer in one. */
async function emulator(handler: Handler): Promise<{ url: string; port: number; requests: Array<{ path: string; auth?: string; body: string }> }> {
  const requests: Array<{ path: string; auth?: string; body: string }> = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      requests.push({ path: request.url ?? "", ...(request.headers.authorization ? { auth: request.headers.authorization } : {}), body });
      handler(request, body, response);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, port, requests };
}

const json = (response: ServerResponse, status: number, body: unknown) => {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
};

function ensured(port: number) {
  return { providerRef: "ownbot-c-1", generation: 1, endpoint: { host: "127.0.0.1", port }, token: COMPUTER_TOKEN, specHash: "a".repeat(64), fresh: true };
}

test("Web access accepts routed health and maps only the fixed supervisor firewall refusal", async () => {
  const request = { botId: BOT, ownerKey: "f".repeat(64), generation: 1, fence: 1, egress: { ...EGRESS, mode: "open" as const } };
  const ctx = context();
  const provider = new DockerSandboxProvider({
    supervisorUrl: "http://127.0.0.1:4300",
    supervisorToken: SUPERVISOR_TOKEN,
    fetch: async (input) => new URL(String(input)).pathname === "/health"
      ? Response.json({ ready: true, guard: true, offline: false, proxy: true, workspace: true })
      : Response.json(ensured(4100)),
  });
  const openRef = await provider.provision(request, permit, ctx);
  await expect(provider.prepare(openRef, permit, ctx)).resolves.toBeUndefined();
  const restrictedRef = await provider.provision({ ...request, egress: EGRESS }, permit, ctx);
  await expect(provider.prepare(restrictedRef, permit, ctx)).rejects.toBeInstanceOf(SandboxUnavailableError);

  const blocked = new DockerSandboxProvider({
    supervisorUrl: "http://127.0.0.1:4300",
    supervisorToken: SUPERVISOR_TOKEN,
    fetch: async () => Response.json({ error: "egress_firewall_required" }, { status: 503 }),
  });
  await expect(blocked.provision(request, permit, ctx)).rejects.toMatchObject({
    reason: "egress_firewall_required",
    message: expect.stringContaining("sudo bash apps/supervisor/scripts/restrict-computer-egress.sh"),
  });
});

test("a provider configuration mount refusal reaches the caller with a fixed message", async () => {
  const provider = new DockerSandboxProvider({
    supervisorUrl: "http://127.0.0.1:4300",
    supervisorToken: SUPERVISOR_TOKEN,
    fetch: async () => Response.json({ error: "provider_config_invalid" }, { status: 503 }),
  });
  await expect(provider.provision({ botId: BOT, ownerKey: "f".repeat(64), generation: 1, fence: 1, egress: EGRESS }, permit, context()))
    .rejects.toMatchObject({ reason: "provider_config_invalid", message: "The read-only provider configuration could not be verified or mounted." });
});

test("the Docker adapter forwards the trusted Team Computer identity with the bot's policy", async () => {
  const request = { botId: BOT, ownerKey: "f".repeat(64), teamKey: "e".repeat(64), teamShared: true as const, generation: 1, fence: 1, egress: EGRESS };
  const provider = new DockerSandboxProvider({
    supervisorUrl: "http://127.0.0.1:4300",
    supervisorToken: SUPERVISOR_TOKEN,
    fetch: async (input, options) => {
      expect(new URL(String(input)).pathname).toBe(`/computers/${BOT}/ensure`);
      expect(JSON.parse(String(options?.body))).toEqual({ ownerKey: request.ownerKey, teamKey: request.teamKey, teamShared: true, generation: 1, fence: 1, egress: EGRESS });
      return Response.json(ensured(4100));
    },
  });
  await expect(provider.provision(request, permit, context())).resolves.toMatchObject({ botId: BOT, generation: 1 });
});

test("the Docker adapter authenticates inventory and only returns exited runtimes for cleanup", async () => {
  const runtime = { botId: BOT, generation: 3, ownerHash: "f".repeat(64), specHash: "d".repeat(64) };
  const provider = new DockerSandboxProvider({
    supervisorUrl: "http://127.0.0.1:4300", supervisorToken: SUPERVISOR_TOKEN,
    fetch: async (input, options) => {
      expect(new URL(String(input)).pathname).toBe("/computers");
      expect(new Headers(options?.headers).get("authorization")).toBe(`Bearer ${SUPERVISOR_TOKEN}`);
      return Response.json({ computers: [
        { ...runtime, providerRef: "crashed", state: "exited" }, { ...runtime, providerRef: "active", state: "running" },
      ] });
    },
  });
  expect(await provider.exitedComputers(AbortSignal.timeout(1_000))).toEqual([{ ...runtime, providerRef: "crashed", state: "exited" }]);
});

test("a provider CLI that is not installed reaches the caller with a fixed message", async () => {
  const provider = new DockerSandboxProvider({
    supervisorUrl: "http://127.0.0.1:4300",
    supervisorToken: SUPERVISOR_TOKEN,
    fetch: async () => Response.json({ error: "provider_not_installed" }, { status: 503 }),
  });
  await expect(provider.provision({ botId: BOT, ownerKey: "f".repeat(64), generation: 1, fence: 1, egress: EGRESS }, permit, context()))
    .rejects.toMatchObject({ reason: "provider_not_installed", message: PROVIDER_RUN_ERROR_MESSAGES.notInstalled });
});

async function provisioned(handler: Handler) {
  let port = 0;
  const server = await emulator((request, body, response) => {
    if (request.url === `/computers/${BOT}/ensure`) return json(response, 200, ensured(port));
    handler(request, body, response);
  });
  port = server.port;
  const provider = new DockerSandboxProvider({ supervisorUrl: server.url, supervisorToken: SUPERVISOR_TOKEN });
  const ctx = context();
  const ref = await provider.provision({ botId: BOT, ownerKey: "f".repeat(64), generation: 1, fence: 1, egress: EGRESS }, permit, ctx);
  return { provider, ref, ctx, server };
}

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of iterable) out.push(item);
  return out;
}

describe("sandbox settings and factory", () => {
  test("unset or none is off; an unknown provider refuses to start; docker needs a token", () => {
    expect(readSandboxSettings({})).toEqual({ provider: "none" });
    expect(readSandboxSettings({ SANDBOX_PROVIDER: " none " })).toEqual({ provider: "none" });
    expect(() => readSandboxSettings({ SANDBOX_PROVIDER: "host" })).toThrow(/Unknown SANDBOX_PROVIDER/);
    expect(() => readSandboxSettings({ SANDBOX_PROVIDER: "docker" })).toThrow(/SANDBOX_SUPERVISOR_TOKEN/);
    expect(readSandboxSettings({ SANDBOX_PROVIDER: "docker", SANDBOX_SUPERVISOR_TOKEN: SUPERVISOR_TOKEN })).toMatchObject({ provider: "docker", supervisorUrl: "http://127.0.0.1:4300" });
    expect(createSandboxProvider({ provider: "none" }).kind).toBe("none");
  });

  test("rejects the fake sandbox provider in production", () => {
    expect(() => readSandboxSettings({ SANDBOX_PROVIDER: "fake", NODE_ENV: "production" })).toThrow(/SANDBOX_PROVIDER=fake/);
    expect(readSandboxSettings({ SANDBOX_PROVIDER: "fake", NODE_ENV: "test" })).toEqual({ provider: "fake" });
    expect(readSandboxSettings({ SANDBOX_PROVIDER: "none", NODE_ENV: "production" })).toEqual({ provider: "none" });
  });

  test("the docker provider only talks to a loopback supervisor", () => {
    expect(isLoopbackHttpUrl("http://127.0.0.1:4300")).toBe(true);
    expect(isLoopbackHttpUrl("https://127.0.0.1:4300")).toBe(false);
    expect(isLoopbackHttpUrl("http://10.0.0.5:4300")).toBe(false);
    expect(isLoopbackHttpUrl("http://user:pw@127.0.0.1:4300")).toBe(false);
    expect(() => new DockerSandboxProvider({ supervisorUrl: "http://example.com", supervisorToken: SUPERVISOR_TOKEN })).toThrow(/loopback/);
  });
});

describe("none provider", () => {
  test("every call fails closed with SandboxUnavailableError", async () => {
    const provider: SandboxProvider = new NoneSandboxProvider();
    const ref = { id: "", botId: BOT, kind: "none", providerRef: "x", generation: 1, fresh: false } as ComputerRef;
    await expect(provider.provision({ botId: BOT, ownerKey: "f".repeat(64), generation: 1, fence: 0, egress: EGRESS }, permit, context())).rejects.toBeInstanceOf(SandboxUnavailableError);
    await expect(collect(provider.execute(ref, { command: "ls", timeoutMs: 1000 }, permit, context()))).rejects.toBeInstanceOf(SandboxUnavailableError);
    await expect(provider.readFile(ref, "a", { maxBytes: 10 }, permit, context())).rejects.toBeInstanceOf(SandboxUnavailableError);
  });
});

describe("fake provider", () => {
  test("workspaces are per bot; paths are checked; commands are the test's, never a host shell", async () => {
    const provider: SandboxProvider = new FakeSandboxProvider(async function* (request) {
      yield { type: "stdout", data: `ran ${request.command}` };
      yield { type: "exit", code: 0, timedOut: false, truncated: false, clean: true };
    });
    const other = "44444444-4444-4444-8444-444444444444";
    const a = await provider.provision({ botId: BOT, ownerKey: "f".repeat(64), generation: 1, fence: 0, egress: EGRESS }, permit, context());
    const b = await provider.provision({ botId: other, ownerKey: "e".repeat(64), generation: 1, fence: 0, egress: EGRESS }, permit, context());
    await provider.writeFile(a, { path: "notes.txt", content: "A", append: false }, permit, context());
    expect((await provider.listFiles(b, ".", permit, context())).entries).toEqual([]);
    await expect(provider.readFile(b, "notes.txt", { maxBytes: 10 }, permit, context())).rejects.toMatchObject({ code: "not_found" });
    await expect(provider.readFile(a, "../etc/passwd", { maxBytes: 10 }, permit, context())).rejects.toMatchObject({ code: "path_refused" });
    expect(await collect(provider.execute(a, { command: "id", timeoutMs: 1000 }, permit, context()))).toEqual([
      { type: "stdout", data: "ran id" },
      { type: "exit", code: 0, timedOut: false, truncated: false, clean: true },
    ]);
  });
});

describe("docker provider over HTTP", () => {
  test("raw file calls stream bytes with a signed authority and a bounded content length", async () => {
    const ctx = context();
    const bytes = Uint8Array.of(0, 255, 2);
    const path = "attachments/5c1dad90/résumé.png";
    const signature = createHmac("sha256", COMPUTER_TOKEN).update(authorityPayload(ctx.authority)).digest("hex");
    const provider = new DockerSandboxProvider({
      supervisorUrl: "http://127.0.0.1:4300", supervisorToken: SUPERVISOR_TOKEN,
      fetch: async (url, init) => {
        const endpoint = new URL(String(url)).pathname;
        if (endpoint.endsWith("/ensure")) return Response.json(ensured(4512));
        const request = new Request(url, init);
        expect(request.headers.get("authorization")).toBe(`Bearer ${COMPUTER_TOKEN}`);
        if (endpoint === "/files/read-raw") {
          expect(await request.json()).toEqual({ path, maxBytes: 5, authority: ctx.authority, signature });
          return new Response(bytes, { headers: { "content-length": String(bytes.length) } });
        }
        expect(endpoint).toBe("/files/write-raw");
        expect(request.headers.get("content-length")).toBe(String(bytes.length));
        expect(request.headers.get("x-ownbot-path")).toBe(encodeURIComponent(path));
        expect(request.headers.get("x-ownbot-signature")).toBe(signature);
        expect(JSON.parse(Buffer.from(request.headers.get("x-ownbot-authority")!, "base64url").toString())).toEqual(ctx.authority);
        expect(new Uint8Array(await request.arrayBuffer())).toEqual(bytes);
        return Response.json({ bytes: bytes.length });
      },
    });
    const ref = await provider.provision({ botId: BOT, ownerKey: "f".repeat(64), generation: 1, fence: 1, egress: EGRESS }, permit, ctx);
    const file = await provider.readFileBytes(ref, path, { maxBytes: 5 }, permit, ctx);
    expect(file.sizeBytes).toBe(3);
    await expect(provider.writeFileBytes(ref, { path, bytes: file.stream, sizeBytes: file.sizeBytes }, permit, ctx)).resolves.toEqual({ bytes: 3 });
  });

  test("provision asks the supervisor with its token; the ref holds no token or endpoint", async () => {
    const { ref, server } = await provisioned(() => {});
    expect(server.requests[0]).toMatchObject({ path: `/computers/${BOT}/ensure`, auth: `Bearer ${SUPERVISOR_TOKEN}` });
    expect(JSON.parse(server.requests[0]!.body)).toEqual({ ownerKey: "f".repeat(64), generation: 1, fence: 1, egress: EGRESS });
    expect(ref).toEqual({ id: "", botId: BOT, kind: "docker", providerRef: "ownbot-c-1", generation: 1, fresh: true });
    expect(JSON.stringify(ref)).not.toContain(COMPUTER_TOKEN);
  });

  test("exec sends the signed authority with the computer token and parses NDJSON frames", async () => {
    const { provider, ref, ctx, server } = await provisioned((request, _body, response) => {
      if (request.url !== "/exec") return json(response, 404, { error: "not_found" });
      response.writeHead(200, { "content-type": "application/x-ndjson" });
      response.write('{"type":"stdout","data":"hel');
      response.write('lo"}\n{"type":"stderr","data":"e"}\n');
      response.end('{"type":"exit","code":0,"timedOut":false,"truncated":false,"clean":true}\n');
    });
    const events = await collect(provider.execute(ref, { command: "echo hello", timeoutMs: 5000 }, permit, ctx));
    expect(events).toEqual([{ type: "stdout", data: "hello" }, { type: "stderr", data: "e" }, { type: "exit", code: 0, timedOut: false, truncated: false, clean: true }]);
    const sent = server.requests.find((entry) => entry.path === "/exec")!;
    expect(sent.auth).toBe(`Bearer ${COMPUTER_TOKEN}`);
    const body = JSON.parse(sent.body);
    expect(body).toMatchObject({ command: "echo hello", timeoutMs: 5000, authority: ctx.authority });
    expect(body.signature).toBe(createHmac("sha256", COMPUTER_TOKEN).update(authorityPayload(ctx.authority)).digest("hex"));
  });

  test("a stream without exit, a malformed frame or a second exit is unavailable", async () => {
    for (const lines of [
      '{"type":"stdout","data":"x"}\n',
      '{"type":"stdout","data":"x","extra":1}\n{"type":"exit","code":0,"timedOut":false,"truncated":false,"clean":true}\n',
      '{"type":"exit","code":0,"timedOut":false,"truncated":false,"clean":true}\n{"type":"exit","code":0,"timedOut":false,"truncated":false,"clean":true}\n',
    ]) {
      const { provider, ref, ctx } = await provisioned((_request, _body, response) => {
        response.writeHead(200);
        response.end(lines);
      });
      await expect(collect(provider.execute(ref, { command: "x", timeoutMs: 1000 }, permit, ctx))).rejects.toBeInstanceOf(SandboxUnavailableError);
    }
  });

  test("a refusal keeps its fixed code; anything else is unavailable", async () => {
    const { provider, ref, ctx } = await provisioned((request, _body, response) => {
      if (request.url === "/files/read") return json(response, 403, { error: "path_refused" });
      return json(response, 500, { error: "something /etc/secret" });
    });
    await expect(provider.readFile(ref, "a.txt", { maxBytes: 10 }, permit, ctx)).rejects.toEqual(new SandboxRequestError("path_refused"));
    await expect(provider.writeFile(ref, { path: "a.txt", content: "x", append: false }, permit, ctx)).rejects.toBeInstanceOf(SandboxUnavailableError);
  });

  test("prepare fails closed unless the computer reports guard, offline, its proxy and workspace", async () => {
    for (const health of [
      { ready: true, guard: false, offline: true, proxy: true, workspace: true },
      { ready: true, guard: true, offline: true, proxy: false, workspace: true },
      { ready: true, guard: true, offline: true, workspace: true },
      { ready: true, guard: true, offline: false, proxy: true, workspace: true },
      { ready: true, guard: true, offline: true, proxy: true },
    ]) {
      const { provider, ref, ctx } = await provisioned((_request, _body, response) => json(response, 200, health));
      await expect(provider.prepare(ref, permit, ctx)).rejects.toBeInstanceOf(SandboxUnavailableError);
    }
    const { provider, ref, ctx } = await provisioned((_request, _body, response) => json(response, 200, { ready: true, guard: true, offline: true, proxy: true, workspace: true }));
    await expect(provider.prepare(ref, permit, ctx)).resolves.toBeUndefined();
  });

  test("a ref this process never ensured is unavailable: no request without a known token", async () => {
    const server = await emulator((_request, _body, response) => json(response, 200, {}));
    const provider = new DockerSandboxProvider({ supervisorUrl: server.url, supervisorToken: SUPERVISOR_TOKEN });
    const ref: ComputerRef = { id: "", botId: BOT, kind: "docker", providerRef: "ownbot-c-1", generation: 1, fresh: false };
    await expect(provider.listFiles(ref, ".", permit, context())).rejects.toBeInstanceOf(SandboxUnavailableError);
    expect(server.requests).toEqual([]);
  });
});

describe("docker provider through the supervisor tunnel (Compose)", () => {
  // A TEST-NET address the test host cannot route to: only the supervisor can reach the computer.
  const UNREACHABLE = { host: "192.0.2.10", port: 4100 };

  /** The supervisor accepts CONNECT to the unreachable endpoint and forwards it to the computer emulator. */
  async function tunnelled(computer: Handler, onUpgrade?: (socket: Duplex) => void) {
    const target = await emulator(computer);
    const computerServer = servers.at(-1) as unknown as Server;
    if (onUpgrade) computerServer.on("upgrade", (_request, socket) => onUpgrade(socket));
    const connects: Array<{ target: string; auth?: string }> = [];
    const supervisor = await emulator((request, _body, response) => {
      if (request.url === `/computers/${BOT}/ensure`) return json(response, 200, { ...ensured(0), endpoint: UNREACHABLE });
      json(response, 404, {});
    });
    const supervisorServer = servers.at(-1) as unknown as Server;
    supervisorServer.on("connect", (request: IncomingMessage, client: Duplex, head: Buffer) => {
      connects.push({ target: request.url ?? "", ...(request.headers["proxy-authorization"] ? { auth: request.headers["proxy-authorization"] } : {}) });
      const upstream = netConnect(target.port, "127.0.0.1", () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) upstream.write(head);
        upstream.pipe(client).pipe(upstream);
      });
      upstream.on("error", () => client.destroy());
      client.on("error", () => upstream.destroy());
    });
    const provider = new DockerSandboxProvider({ supervisorUrl: supervisor.url, supervisorToken: SUPERVISOR_TOKEN, computerTunnel: true });
    const ctx = context();
    const ref = await provider.provision({ botId: BOT, ownerKey: "f".repeat(64), generation: 1, fence: 1, egress: EGRESS }, permit, ctx);
    return { provider, ref, ctx, connects, computer: target };
  }

  test("health, files and agent stdio reach the computer only through the authenticated CONNECT route", async () => {
    const bytes = Uint8Array.of(7, 8, 9);
    const { provider, ref, ctx, connects, computer } = await tunnelled((request, _body, response) => {
      if (request.url === "/health") return json(response, 200, { ready: true, guard: true, offline: true, proxy: true, workspace: true });
      if (request.url === "/files/write-raw") return json(response, 200, { bytes: 3 });
      json(response, 404, {});
    }, (socket) => socket.end("HTTP/1.1 409 Conflict\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"));
    await expect(provider.prepare(ref, permit, ctx)).resolves.toBeUndefined();
    const stream = Readable.toWeb(Readable.from([bytes])) as ReadableStream<Uint8Array>;
    await expect(provider.writeFileBytes(ref, { path: "notes/a.bin", bytes: stream, sizeBytes: 3 }, permit, ctx)).resolves.toEqual({ bytes: 3 });
    await expect(provider.openAgentStdio(ref, { profile: "codex" } as unknown as AgentStdioLaunch, permit, ctx)).rejects.toMatchObject({ code: "busy" });
    expect(connects).toEqual(Array(3).fill({ target: "192.0.2.10:4100", auth: `Bearer ${SUPERVISOR_TOKEN}` }));
    expect(computer.requests.map(({ path, auth }) => ({ path, auth }))).toEqual([
      { path: "/health", auth: `Bearer ${COMPUTER_TOKEN}` }, { path: "/files/write-raw", auth: `Bearer ${COMPUTER_TOKEN}` },
    ]);
  });

  test("the tunnel is on only for Compose clients of the supervisor socket", () => {
    const docker = { SANDBOX_PROVIDER: "docker", SANDBOX_SUPERVISOR_TOKEN: SUPERVISOR_TOKEN };
    expect(readSandboxSettings({ ...docker, OWNBOT_SUPERVISOR_TUNNEL: "client" })).toMatchObject({ computerTunnel: true });
    expect(readSandboxSettings(docker)).not.toHaveProperty("computerTunnel");
    expect(readSandboxSettings({ ...docker, OWNBOT_SUPERVISOR_TUNNEL: "host" })).not.toHaveProperty("computerTunnel");
  });

  test("aborting an active CLI still receives its cleanup frame through the tunnel", async () => {
    const exit = { type: "exit", code: null, signal: 15, clean: true };
    const { provider, ref, ctx } = await tunnelled((_request, _body, response) => json(response, 404, {}), (socket) => {
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: ${AGENT_STDIO_PROTOCOL}\r\n\r\n`);
      socket.once("data", () => socket.write('{"type":"stdout","data":"cmVhZHk="}\n'));
      socket.once("end", () => socket.end(`${JSON.stringify(exit)}\n`));
    });
    const controller = new AbortController();
    const session = await provider.openAgentStdio(ref, { profile: "codex" }, permit, { ...ctx, signal: controller.signal });
    const events = session.events[Symbol.asyncIterator]();
    await expect(events.next()).resolves.toMatchObject({ value: { type: "stdout" } });
    controller.abort();
    await expect(session.writeStdin(Buffer.from("late input"))).rejects.toMatchObject({ reason: "connection_lost" });
    await expect(events.next()).resolves.toEqual({ done: false, value: exit });
    await expect(events.next()).resolves.toMatchObject({ done: true });
  });

  test.each([
    ["an older computer", "", { "content-type": "text/event-stream" }],
    ["a computer that reads plan usage", `${AGENT_STDIO_PLAN_USAGE_HEADER}: 1\r\n`,
      { "content-type": "text/event-stream", "x-codex-primary-used-percent": "37" }],
  ])("model reply headers sent to %s match what it accepts", async (_name, advertised, expected) => {
    let received!: (line: string) => void;
    const line = new Promise<string>((resolve) => { received = resolve; });
    const { provider, ref, ctx } = await tunnelled((_request, _body, response) => json(response, 404, {}), (socket) => {
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: ${AGENT_STDIO_PROTOCOL}\r\n${advertised}\r\n`);
      let text = "";
      socket.on("data", (data) => {
        text += data.toString();
        const head = text.split("\n").find((part) => part.includes("\"model_head\""));
        if (head) received(head);
      });
    });
    const controller = new AbortController();
    const session = await provider.openAgentStdio(ref, { profile: "codex" }, permit, { ...ctx, signal: controller.signal });
    await session.answerModel!({ type: "model_head", id: 1, status: 200,
      headers: { "content-type": "text/event-stream", "x-codex-primary-used-percent": "37" } });
    expect(JSON.parse(await line)).toEqual({ type: "model_head", id: 1, status: 200, headers: expected });
    controller.abort();
  });
});

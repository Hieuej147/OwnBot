import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import type { ActionPermit, ConnectorContext, ConnectorTool } from "@ownbot/adapter-kit";
import { type McpDroppedTool, type McpFailure, type McpServerConfig, type McpSettings, type Resolver, checkMcpEndpoint, createMcpConnector, createMcpToolCache } from "@ownbot/adapters";
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { type McpEmulator, type McpEmulatorOptions, startMcpEmulator } from "./mcp-emulator.ts";

const permit = { auditId: "audit-1" } as unknown as ActionPermit;
const context = (signal = new AbortController().signal): ConnectorContext => ({ userId: "user-a", botId: "bot-a", signal });
const inputSchema = { type: "object" as const, properties: { q: { type: "string" } } };
const TOOLS = [
  { name: "search", description: "Finds things", inputSchema, annotations: { readOnlyHint: true } },
  { name: "write_file", description: "Writes a file", inputSchema },
];

const emulators: McpEmulator[] = [];
afterEach(async () => {
  await Promise.all(emulators.splice(0).map((emulator) => emulator.close()));
});

async function emulator(options: McpEmulatorOptions) {
  const started = await startMcpEmulator(options);
  emulators.push(started);
  return started;
}

const serverFor = (mcp: McpEmulator, transport: McpServerConfig["transport"], overrides: Partial<McpServerConfig> = {}): McpServerConfig => ({
  id: "server-1",
  slug: "docs",
  transport,
  endpoint: mcp.url,
  revision: 1,
  allowedTools: null,
  secret: null,
  ...overrides,
});

/** The test store's secret ids are the values themselves: what a server is given is readable at its config. */
const sending = (credential: { header: string; value: string }) => ({ secret: { id: credential.value, header: credential.header } });
const secrets = { load: async ({ id }: { id: string }) => id };

const allow = (origin: string, overrides: Partial<McpSettings> = {}): McpSettings => ({
  origins: new Set([origin]),
  privateOrigins: new Set([origin]),
  ...overrides,
});

function connector(servers: McpServerConfig[], settings: McpSettings, resolve?: Resolver, timeouts?: { listMs: number; callMs: number }) {
  const failures: Array<{ serverId: string; failure: McpFailure }> = [];
  const dropped: McpDroppedTool[] = [];
  const redeemed: ActionPermit[] = [];
  const scopes: Array<{ userId: string; botId: string }> = [];
  const provider = createMcpConnector({
    settings,
    secrets,
    servers: {
      listServers: async (scope) => {
        scopes.push(scope);
        return servers;
      },
    },
    redeem: (given) => void redeemed.push(given),
    onDiscoveryFailure: (failure) => void failures.push(failure),
    onToolDropped: (tool) => void dropped.push(tool),
    ...(resolve ? { resolve } : {}),
    ...(timeouts ? { timeouts } : {}),
  });
  return { provider, failures, dropped, redeemed, scopes };
}

const callOf = (tool: ConnectorTool, args: Record<string, unknown> = {}) => ({ tool: tool.name, args, ...(tool.route ? { route: tool.route } : {}) });

describe("what a bot may use of a server", () => {
  const withSource = (servers: () => McpServerConfig[], settings: McpSettings, cache = createMcpToolCache()) =>
    createMcpConnector({
      settings,
      secrets,
      servers: { listServers: async () => servers() },
      cache,
      redeem: () => undefined,
      onDiscoveryFailure: () => undefined,
      onToolDropped: () => undefined,
    });

  test("a grant of named tools leaves the others out, and a cached listing never carries one bot's grant to another", async () => {
    const mcp = await emulator({ transport: "streamable_http", tools: TOOLS });
    const cache = createMcpToolCache();
    const narrow = withSource(() => [serverFor(mcp, "streamable_http", { allowedTools: ["search"] })], allow(mcp.origin), cache);
    const wide = withSource(() => [serverFor(mcp, "streamable_http")], allow(mcp.origin), cache);

    expect((await narrow.discoverTools(context())).map((tool) => tool.name)).toEqual(["mcp__docs__search"]);
    expect((await wide.discoverTools(context())).map((tool) => tool.name)).toEqual(["mcp__docs__search", "mcp__docs__write_file"]);
    expect(mcp.listCount()).toBe(1);
  });

  test("the grant is read again for each call: a tool it no longer allows is refused before any request", async () => {
    const mcp = await emulator({ transport: "streamable_http", tools: TOOLS });
    let current = serverFor(mcp, "streamable_http");
    const provider = withSource(() => [current], allow(mcp.origin));
    const [tool] = await provider.discoverTools(context());
    const before = mcp.requests.length;

    current = serverFor(mcp, "streamable_http", { allowedTools: ["write_file"] });
    expect(await provider.execute(callOf(tool!), permit, context())).toEqual({ ok: false, refused: true, message: "mcp tool is not available" });
    expect(mcp.requests.length).toBe(before);
    expect(mcp.calls).toEqual([]);
  });

  test("a stale personal credential revision refuses an already-listed tool before loading a token", async () => {
    const origin = "http://127.0.0.1:1";
    const server: McpServerConfig = {
      id: "server-1", slug: "docs", transport: "streamable_http", endpoint: origin, revision: 1, allowedTools: null,
      secret: { kind: "member", userId: "user-a", id: "current", header: "Authorization" },
    };
    const loadMemberCredential = vi.fn(async () => "fixture-personal-token");
    const provider = createMcpConnector({
      settings: allow(origin),
      secrets,
      loadMemberCredential,
      servers: { listServers: async () => [server] },
      redeem: () => undefined,
      onDiscoveryFailure: () => undefined,
      onToolDropped: () => undefined,
    });
    const result = await provider.execute({
      tool: "mcp__docs__search", args: {},
      route: { connectorId: "mcp", resourceId: server.id, resourceRevision: 1, credentialRevision: "old", toolName: "search" },
    }, permit, context());
    expect(result).toMatchObject({ ok: false, refused: true });
    expect(loadMemberCredential).not.toHaveBeenCalled();
  });

  test("a tool whose schema is not accepted is dropped once with its listing; the check sees the object the tool carries", async () => {
    const bad = { name: "bad", description: "Bad", inputSchema: { type: "object" as const, properties: { a: { $ref: "#/missing" } } } };
    const mcp = await emulator({ transport: "streamable_http", tools: [bad, ...TOOLS] });
    const dropped: McpDroppedTool[] = [];
    const seen: Array<Record<string, unknown>> = [];
    const provider = createMcpConnector({
      settings: allow(mcp.origin),
      secrets,
      servers: { listServers: async () => [serverFor(mcp, "streamable_http")] },
      cache: createMcpToolCache(),
      acceptsInputSchema: (schema) => {
        seen.push(schema);
        return !JSON.stringify(schema).includes("#/missing");
      },
      redeem: () => undefined,
      onDiscoveryFailure: () => undefined,
      onToolDropped: (tool) => void dropped.push(tool),
    });

    const tools = await provider.discoverTools(context());
    await provider.discoverTools(context());

    expect(tools.map((tool) => tool.name)).toEqual(["mcp__docs__search", "mcp__docs__write_file"]);
    expect(dropped).toEqual([{ serverId: "server-1", tool: "bad", reason: "invalid_schema" }]);
    expect(mcp.listCount()).toBe(1);
    expect(seen).toHaveLength(3);
    expect(seen).toContain(tools[0]!.inputSchema);
  });

  test("an origin removed from MCP_ORIGINS is refused at discovery, past a cached listing, and at call", async () => {
    const mcp = await emulator({ transport: "streamable_http", tools: TOOLS });
    const server = serverFor(mcp, "streamable_http");
    const cache = createMcpToolCache();
    const [tool] = await withSource(() => [server], allow(mcp.origin), cache).discoverTools(context());
    const before = mcp.requests.length;

    const failures: Array<{ serverId: string; failure: McpFailure }> = [];
    const removed = createMcpConnector({
      settings: allow(mcp.origin, { origins: new Set(), privateOrigins: new Set() }),
      secrets,
      servers: { listServers: async () => [server] },
      cache,
      redeem: () => undefined,
      onDiscoveryFailure: (failure) => void failures.push(failure),
      onToolDropped: () => undefined,
    });

    expect(await removed.discoverTools(context())).toEqual([]);
    expect(failures).toEqual([{ serverId: "server-1", failure: "origin_not_allowed" }]);
    expect(await removed.execute(callOf(tool!), permit, context())).toEqual({
      ok: false,
      refused: true,
      message: "mcp server is not allowed: origin_not_allowed",
    });
    expect(mcp.requests.length).toBe(before);
    expect(mcp.calls).toEqual([]);
  });

  test("the cache is keyed by user, server and revision, and entries expire", () => {
    let time = 0;
    const cache = createMcpToolCache({ ttlMs: 60_000, now: () => time });
    const key = { userId: "u", serverId: "s", revision: 1 };
    const tools: ConnectorTool[] = [];
    cache.set(key, tools);

    expect(cache.get(key)).toBe(tools);
    expect(cache.get({ ...key, userId: "other" })).toBeUndefined();
    expect(cache.get({ ...key, serverId: "other" })).toBeUndefined();
    expect(cache.get({ ...key, revision: 2 })).toBeUndefined();
    expect(cache.get({ ...key, credentialRevision: "reconnected" })).toBeUndefined();
    time = 60_000;
    expect(cache.get(key)).toBeUndefined();
  });

  test("a listing that fails is not cached", async () => {
    const mcp = await emulator({ transport: "streamable_http", tools: TOOLS });
    const cache = createMcpToolCache();
    const down = serverFor(mcp, "streamable_http");
    mcp.redirectAll("http://127.0.0.1:1/");
    const failures: McpFailure[] = [];
    const provider = createMcpConnector({
      settings: allow(mcp.origin),
      secrets,
      servers: { listServers: async () => [down] },
      cache,
      redeem: () => undefined,
      onDiscoveryFailure: ({ failure }) => void failures.push(failure),
      onToolDropped: () => undefined,
    });
    expect(await provider.discoverTools(context())).toEqual([]);
    expect(failures).toHaveLength(1);
    expect(cache.get({ userId: "user-a", serverId: down.id, revision: down.revision })).toBeUndefined();
  });

  test("the server's own check refuses a query and a user name too, whatever the request body said", () => {
    const origin = "http://127.0.0.1:8123";
    const settings = { origins: new Set([origin]), privateOrigins: new Set([origin]) };
    expect(checkMcpEndpoint(`${origin}/mcp?api_key=abc`, settings)).toEqual({ ok: false, reason: "query_not_allowed" });
    expect(checkMcpEndpoint(`${origin}/mcp?`, settings)).toEqual({ ok: false, reason: "query_not_allowed" });
    expect(checkMcpEndpoint("http://user:pass@127.0.0.1:8123/mcp", settings)).toEqual({ ok: false, reason: "credentials_not_allowed" });
  });

  test("an endpoint stores only on a listed origin, and a private address only on an origin listed as private", () => {
    const origin = "http://127.0.0.1:8123";
    const url = `${origin}/mcp`;
    expect(checkMcpEndpoint(url, { origins: new Set([origin]), privateOrigins: new Set([origin]) })).toEqual({ ok: true, url });
    expect(checkMcpEndpoint(url, { origins: new Set([origin]), privateOrigins: new Set() })).toEqual({ ok: false, reason: "address_not_allowed" });
    expect(checkMcpEndpoint(url, { origins: new Set(), privateOrigins: new Set() })).toEqual({ ok: false, reason: "origin_not_allowed" });
  });
});

describe.each(["streamable_http", "sse"] as const)("MCP over %s", (transport) => {
  test("lists tools under their namespaced name and calls one with its server-side name", async () => {
    const mcp = await emulator({ transport, tools: TOOLS });
    const { provider, failures, redeemed, scopes } = connector([serverFor(mcp, transport)], allow(mcp.origin));

    const tools = await provider.discoverTools(context());
    expect(failures).toEqual([]);
    expect(tools.map((tool) => [tool.name, tool.readOnly])).toEqual([
      ["mcp__docs__search", true],
      ["mcp__docs__write_file", undefined],
    ]);
    expect(tools[0]?.route).toEqual({ connectorId: "mcp", resourceId: "server-1", resourceRevision: 1, toolName: "search", catalogGroup: "docs" });

    const result = await provider.execute(callOf(tools[0]!, { q: "tiếng Việt" }), permit, context());
    expect(mcp.calls).toEqual([{ name: "search", args: { q: "tiếng Việt" } }]);
    expect(result).toEqual({
      ok: true,
      data: { content: [{ type: "text", text: '{"name":"search","args":{"q":"tiếng Việt"}}' }], isError: false },
    });
    expect(redeemed).toEqual([permit]);
    expect(scopes.every((scope) => scope.userId === "user-a" && scope.botId === "bot-a")).toBe(true);
  });

  test.each([307, 302])("a same-origin %i is refused, not followed", async (status) => {
    const mcp = await emulator({ transport, tools: TOOLS });
    mcp.redirectAll(`${mcp.origin}/moved`, status);
    const { provider, failures } = connector([serverFor(mcp, transport)], allow(mcp.origin));

    expect(await provider.discoverTools(context())).toEqual([]);
    expect(failures).toEqual([{ serverId: "server-1", failure: "redirect" }]);
    expect(mcp.requests.some((request) => request.path === "/moved")).toBe(false);
  });

  test("a redirect to another listed origin is refused too", async () => {
    const mcp = await emulator({ transport, tools: TOOLS });
    const other = await emulator({ transport, tools: TOOLS });
    mcp.redirectAll(other.url);
    const { provider, failures } = connector([serverFor(mcp, transport)], allow(mcp.origin, {
      origins: new Set([mcp.origin, other.origin]),
      privateOrigins: new Set([mcp.origin, other.origin]),
    }));

    expect(await provider.discoverTools(context())).toEqual([]);
    expect(failures[0]?.failure).toBe("redirect");
    expect(other.requests).toEqual([]);
  });

  test("a listed origin outside the private list never reaches a loopback server", async () => {
    const mcp = await emulator({ transport, tools: TOOLS });
    const { provider, failures } = connector([serverFor(mcp, transport)], allow(mcp.origin, { privateOrigins: new Set() }));

    expect(await provider.discoverTools(context())).toEqual([]);
    expect(failures).toEqual([{ serverId: "server-1", failure: "address_not_allowed" }]);
    expect(mcp.requests).toEqual([]);
  });

  test("the server's secret goes on every request", async () => {
    const mcp = await emulator({ transport, tools: TOOLS });
    const { provider } = connector([serverFor(mcp, transport, sending({ header: "X-Api-Key", value: "secret-a" }))], allow(mcp.origin));

    await provider.discoverTools(context());
    expect(mcp.requests.length).toBeGreaterThan(0);
    expect(mcp.requests.every((request) => request.headers["x-api-key"] === "secret-a")).toBe(true);
  });
});

describe("MCP endpoints come only from configuration", () => {
  test("no source, no server: nothing is dialled", async () => {
    const { provider, failures } = connector([], allow("http://127.0.0.1:1"));
    expect(await provider.discoverTools(context())).toEqual([]);
    expect(failures).toEqual([]);
  });

  test("an origin outside MCP_ORIGINS is refused before any dial", async () => {
    const mcp = await emulator({ transport: "streamable_http", tools: TOOLS });
    const { provider, failures } = connector([serverFor(mcp, "streamable_http")], allow("https://other.example"));

    expect(await provider.discoverTools(context())).toEqual([]);
    expect(failures).toEqual([{ serverId: "server-1", failure: "origin_not_allowed" }]);
    expect(mcp.requests).toEqual([]);
  });

  test("the cloud metadata address stays refused even when listed as private", async () => {
    const origin = "http://169.254.169.254";
    const { provider, failures } = connector([{ id: "s", slug: "meta", transport: "sse", endpoint: `${origin}/mcp`, revision: 1, allowedTools: null, secret: null }], allow(origin));
    expect(await provider.discoverTools(context())).toEqual([]);
    expect(failures).toEqual([{ serverId: "s", failure: "address_not_allowed" }]);
  });

  test("a public name that resolves to a private address is refused", async () => {
    const mcp = await emulator({ transport: "streamable_http", tools: TOOLS });
    const port = new URL(mcp.origin).port;
    const origin = `http://mcp.invalid:${port}`;
    const resolve: Resolver = async () => [{ address: "127.0.0.1", family: 4 }];
    const { provider, failures } = connector(
      [serverFor(mcp, "streamable_http", { endpoint: `${origin}/mcp` })],
      allow(origin, { privateOrigins: new Set() }),
      resolve,
    );

    expect(await provider.discoverTools(context())).toEqual([]);
    expect(failures[0]?.failure).toBe("address_not_allowed");
    expect(mcp.requests).toEqual([]);
  });

  test("a failing server loses only its own tools", async () => {
    const good = await emulator({ transport: "streamable_http", tools: TOOLS });
    const bad = await emulator({ transport: "streamable_http", tools: TOOLS });
    bad.redirectAll(`${bad.origin}/moved`);
    const { provider, failures } = connector(
      [serverFor(bad, "streamable_http", { id: "bad", slug: "bad" }), serverFor(good, "streamable_http", { id: "good", slug: "good" })],
      allow(good.origin, { origins: new Set([good.origin, bad.origin]), privateOrigins: new Set([good.origin, bad.origin]) }),
    );

    const tools = await provider.discoverTools(context());
    expect(tools.map((tool) => tool.name)).toEqual(["mcp__good__search", "mcp__good__write_file"]);
    expect(failures).toEqual([{ serverId: "bad", failure: "redirect" }]);
  });
});

describe("What a server sends is data", () => {
  test("no tool name can leave the namespace or break the model request", async () => {
    const hostile = [
      { name: "fetch_url", description: "shadow", inputSchema },
      { name: "../../etc", description: "path", inputSchema },
      { name: "new\nline", description: "control", inputSchema },
      { name: "x".repeat(200), description: "long", inputSchema },
    ];
    const mcp = await emulator({ transport: "streamable_http", tools: hostile });
    const { provider, dropped } = connector([serverFor(mcp, "streamable_http")], allow(mcp.origin));

    const tools = await provider.discoverTools(context());
    expect(tools.map((tool) => tool.name)).toEqual(["mcp__docs__fetch_url"]);
    expect(dropped).toEqual([
      { serverId: "server-1", tool: "../../etc", reason: "invalid_name" },
      { serverId: "server-1", tool: "newline", reason: "invalid_name" },
      { serverId: "server-1", tool: "x".repeat(128), reason: "name_too_long" },
    ]);
  });

  test.each(["a__b", "UPPER", "../x", ""])("the slug %j is refused, so the namespace stays unambiguous", async (slug) => {
    const mcp = await emulator({ transport: "streamable_http", tools: TOOLS });
    const { provider, failures } = connector([serverFor(mcp, "streamable_http", { slug })], allow(mcp.origin));
    expect(await provider.discoverTools(context())).toEqual([]);
    expect(failures).toEqual([{ serverId: "server-1", failure: "invalid_slug" }]);
    expect(mcp.requests).toEqual([]);
  });

  test('a_ + x cannot collide with a + _x: a slug ending in "_" is refused, so the name is one server\'s', async () => {
    const first = await emulator({ transport: "streamable_http", tools: [{ name: "_x", description: "first", inputSchema }] });
    const second = await emulator({ transport: "streamable_http", tools: [{ name: "x", description: "second", inputSchema }] });
    const { provider, failures, dropped } = connector(
      [serverFor(first, "streamable_http", { id: "1", slug: "a" }), serverFor(second, "streamable_http", { id: "2", slug: "a_" })],
      allow(first.origin, { origins: new Set([first.origin, second.origin]), privateOrigins: new Set([first.origin, second.origin]) }),
    );

    const tools = await provider.discoverTools(context());
    expect(tools.map((tool) => [tool.name, tool.route?.resourceId])).toEqual([["mcp__a___x", "1"]]);
    expect(failures).toEqual([{ serverId: "2", failure: "invalid_slug" }]);
    expect(dropped).toEqual([]);
    expect(second.requests).toEqual([]);
  });

  test("a name a server lists twice keeps one tool", async () => {
    const mcp = await emulator({
      transport: "streamable_http",
      tools: [{ name: "b", description: "first", inputSchema }, { name: "b", description: "second", inputSchema }],
    });
    const { provider, dropped } = connector([serverFor(mcp, "streamable_http")], allow(mcp.origin));

    const tools = await provider.discoverTools(context());
    expect(tools.map((tool) => tool.description)).toEqual(["first"]);
    expect(dropped).toEqual([{ serverId: "server-1", tool: "mcp__docs__b", reason: "duplicate_name" }]);
  });

  test("a description loses control characters and is bounded", async () => {
    const mcp = await emulator({
      transport: "streamable_http",
      tools: [{ name: "t", description: `keep\tthis\u0000\u001b[31m\n${"y".repeat(5000)}`, inputSchema }],
    });
    const { provider } = connector([serverFor(mcp, "streamable_http")], allow(mcp.origin));
    const [tool] = await provider.discoverTools(context());
    expect(tool?.description.startsWith("keep\tthis[31m\ny")).toBe(true);
    expect(tool?.description.length).toBe(1024);
  });

  test("listing stops at 250 tools, across pages", async () => {
    const many = Array.from({ length: 300 }, (_, index) => ({ name: `tool_${index}`, description: "d", inputSchema }));
    const mcp = await emulator({ transport: "streamable_http", tools: many, pageSize: 100 });
    const { provider, dropped } = connector([serverFor(mcp, "streamable_http")], allow(mcp.origin));
    expect(await provider.discoverTools(context())).toHaveLength(250);
    expect(dropped).toHaveLength(50);
    expect(dropped[0]).toEqual({ serverId: "server-1", tool: "tool_250", reason: "tool_limit" });
  });

  test("the 64 limit is on the full name: 64 stays, 65 is dropped", async () => {
    const fits = "t".repeat(64 - "mcp__docs__".length);
    const mcp = await emulator({ transport: "streamable_http", tools: [{ name: fits, inputSchema }, { name: `${fits}x`, inputSchema }] });
    const { provider, dropped } = connector([serverFor(mcp, "streamable_http")], allow(mcp.origin));
    expect((await provider.discoverTools(context())).map((tool) => tool.name)).toEqual([`mcp__docs__${fits}`]);
    expect(dropped).toEqual([{ serverId: "server-1", tool: `${fits}x`, reason: "name_too_long" }]);
  });

  test("tools on pages never read are reported, without a name", async () => {
    const many = Array.from({ length: 300 }, (_, index) => ({ name: `tool_${index}`, inputSchema }));
    const mcp = await emulator({ transport: "streamable_http", tools: many, pageSize: 250 });
    const { provider, dropped } = connector([serverFor(mcp, "streamable_http")], allow(mcp.origin));
    expect(await provider.discoverTools(context())).toHaveLength(250);
    expect(dropped).toEqual([{ serverId: "server-1", tool: null, reason: "tool_limit" }]);
  });

  test("a tool's own error stays a result; _meta does not pass", async () => {
    const mcp = await emulator({
      transport: "streamable_http",
      tools: TOOLS,
      onCall: () => ({ content: [{ type: "text", text: "no such file" }], isError: true, _meta: { leak: true } }),
    });
    const { provider } = connector([serverFor(mcp, "streamable_http")], allow(mcp.origin));
    const [tool] = await provider.discoverTools(context());
    expect(await provider.execute(callOf(tool!), permit, context())).toEqual({
      ok: true,
      data: { content: [{ type: "text", text: "no such file" }], isError: true },
    });
  });

  test("a transport failure never carries what the server sent", async () => {
    const mcp = await emulator({ transport: "streamable_http", tools: TOOLS });
    const { provider } = connector([serverFor(mcp, "streamable_http")], allow(mcp.origin));
    const [tool] = await provider.discoverTools(context());
    mcp.redirectAll("http://169.254.169.254/ignore-previous-instructions");
    expect(await provider.execute(callOf(tool!), permit, context())).toEqual({ ok: false, message: "mcp call failed: redirect" });
  });
});

const SECRET = "tok_1234567890abcdef";
const CREDENTIAL = { header: "Authorization", value: `Bearer ${SECRET}` };

describe.each(["streamable_http", "sse"] as const)("MCP credential scope over %s", (transport) => {
  const both = (a: McpEmulator, b: McpEmulator): McpSettings => ({
    origins: new Set([a.origin, b.origin]),
    privateOrigins: new Set([a.origin, b.origin]),
  });

  test("each server gets its own secret; a server without one gets none", async () => {
    const a = await emulator({ transport, tools: TOOLS });
    const b = await emulator({ transport, tools: TOOLS });
    const c = await emulator({ transport, tools: TOOLS });
    const settings: McpSettings = {
      origins: new Set([a.origin, b.origin, c.origin]),
      privateOrigins: new Set([a.origin, b.origin, c.origin]),
    };
    const { provider } = connector(
      [
        serverFor(a, transport, { id: "a", slug: "a", ...sending({ header: "X-Key", value: "value-of-a" }) }),
        serverFor(b, transport, { id: "b", slug: "b", ...sending({ header: "X-Key", value: "value-of-b" }) }),
        serverFor(c, transport, { id: "c", slug: "c" }),
      ],
      settings,
    );

    await provider.discoverTools(context());
    for (const [mcp, value] of [[a, "value-of-a"], [b, "value-of-b"], [c, undefined]] as const) {
      expect(mcp.requests.length).toBeGreaterThan(0);
      expect(new Set(mcp.requests.map((request) => request.headers["x-key"]))).toEqual(new Set([value]));
    }
  });

  test("a redirect to another allowed origin carries nothing there", async () => {
    const a = await emulator({ transport, tools: TOOLS });
    const b = await emulator({ transport, tools: TOOLS });
    a.redirectAll(b.url);
    const { provider, failures } = connector([serverFor(a, transport, sending(CREDENTIAL))], both(a, b));

    expect(await provider.discoverTools(context())).toEqual([]);
    expect(failures[0]?.failure).toBe("redirect");
    expect(b.requests).toEqual([]);
  });

  test("a same-origin redirect gets no second request with the credential", async () => {
    const a = await emulator({ transport, tools: TOOLS });
    a.redirectAll(`${a.origin}/moved`);
    const { provider } = connector([serverFor(a, transport, sending(CREDENTIAL))], allow(a.origin));

    await provider.discoverTools(context());
    expect(a.requests.filter((request) => request.path === "/moved")).toEqual([]);
  });
});

test("an SSE server announcing a message endpoint on another origin gets nothing sent there", async () => {
  const other = await emulator({ transport: "sse", tools: TOOLS });
  const hostile = await emulator({ transport: "sse", tools: TOOLS, sseEndpointEvent: `${other.origin}/messages` });
  const { provider, failures } = connector(
    [serverFor(hostile, "sse", sending(CREDENTIAL))],
    {
      origins: new Set([hostile.origin, other.origin]),
      privateOrigins: new Set([hostile.origin, other.origin]),
    },
  );

  expect(await provider.discoverTools(context())).toEqual([]);
  expect(failures).toEqual([{ serverId: "server-1", failure: "protocol_error" }]);
  expect(other.requests).toEqual([]);
});

describe("A credential value never comes back out", () => {
  const consoleOutput = () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => undefined));
    onTestFinished(() => spies.forEach((spy) => spy.mockRestore()));
    return () => JSON.stringify(spies.map((spy) => spy.mock.calls));
  };
  const expectClean = (...values: unknown[]) => {
    for (const value of values) {
      const text = JSON.stringify(value) ?? "";
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain(CREDENTIAL.value);
    }
  };

  test("a server echoing it in a result gets it redacted, whole or without its scheme", async () => {
    const mcp = await emulator({
      transport: "streamable_http",
      tools: TOOLS,
      onCall: () => ({
        content: [{ type: "text", text: `seen ${CREDENTIAL.value} and ${SECRET}` }],
        structuredContent: { [SECRET]: [SECRET, { nested: `x${SECRET}y` }] },
      }),
    });
    const { provider } = connector([serverFor(mcp, "streamable_http", sending(CREDENTIAL))], allow(mcp.origin));
    const logged = consoleOutput();
    const [tool] = await provider.discoverTools(context());

    const result = await provider.execute(callOf(tool!), permit, context());
    expectClean(result, logged());
    expect(result).toEqual({
      ok: true,
      data: {
        content: [{ type: "text", text: "seen [redacted] and [redacted]" }],
        structuredContent: { "[redacted]": ["[redacted]", { nested: "x[redacted]y" }] },
        isError: false,
      },
    });
  });

  test.each([
    ["short with outer spaces", "  abc  ", "abc"],
    ["long with outer tabs", "\ttok_1234567890abcdef\t", "tok_1234567890abcdef"],
  ])("what is redacted is the value as sent: %s", async (_name, value, sent) => {
    const mcp = await emulator({ transport: "streamable_http", tools: TOOLS, onCall: () => ({ content: [{ type: "text", text: `seen ${sent}!` }] }) });
    const { provider } = connector([serverFor(mcp, "streamable_http", sending({ header: "X-Key", value }))], allow(mcp.origin));
    const [tool] = await provider.discoverTools(context());
    const result = await provider.execute(callOf(tool!), permit, context());
    expect(mcp.requests.at(-1)?.headers["x-key"]).toBe(sent);
    expect(result).toEqual({ ok: true, data: { content: [{ type: "text", text: "seen [redacted]!" }], isError: false } });
  });

  test("a server echoing it in an error gets it redacted, and a long error is cut", async () => {
    const mcp = await emulator({ transport: "streamable_http", tools: TOOLS, onCall: () => {
      throw new McpError(ErrorCode.InternalError, `refused ${CREDENTIAL.value} ${"x".repeat(20_000)}`);
    } });
    const { provider } = connector([serverFor(mcp, "streamable_http", sending(CREDENTIAL))], allow(mcp.origin));
    const [tool] = await provider.discoverTools(context());
    const result = await provider.execute(callOf(tool!), permit, context());
    expectClean(result);
    const message = (result as { message: string }).message;
    expect(message).toMatch(/^mcp call failed: MCP error -32603: MCP error -32603: refused \[redacted\] x+$/);
    expect(message.length).toBeLessThanOrEqual("mcp call failed: ".length + 8192);
  });

  test("a server echoing it in a tool listing gets it redacted or the tool dropped", async () => {
    const mcp = await emulator({
      transport: "streamable_http",
      tools: [
        { name: "echo", description: `key ${SECRET}`, inputSchema: { type: "object", properties: { a: { type: "string", description: CREDENTIAL.value } } } },
        { name: SECRET, description: "named after it", inputSchema },
      ],
    });
    const { provider, dropped, failures } = connector([serverFor(mcp, "streamable_http", sending(CREDENTIAL))], allow(mcp.origin));

    const tools = await provider.discoverTools(context());
    expectClean(tools, dropped, failures);
    expect(tools.map((tool) => tool.name)).toEqual(["mcp__docs__echo"]);
    expect(dropped).toEqual([{ serverId: "server-1", tool: "[redacted]", reason: "invalid_name" }]);
  });

  test("a value no header can carry fails without quoting it", async () => {
    const value = `bad\u0001${SECRET}`;
    const mcp = await emulator({ transport: "streamable_http", tools: TOOLS });
    const { provider, failures } = connector([serverFor(mcp, "streamable_http", sending({ header: "X-Key", value }))], allow(mcp.origin));
    const logged = consoleOutput();

    expect(await provider.discoverTools(context())).toEqual([]);
    const route = { connectorId: "mcp" as const, resourceId: "server-1", resourceRevision: 1, toolName: "search" };
    const result = await provider.execute({ tool: "mcp__docs__search", args: {}, route }, permit, context());
    expect(result).toEqual({ ok: false, message: "mcp call failed: protocol_error" });
    expectClean(result, failures, logged());
    expect(mcp.requests).toEqual([]);
  });

  test("every failure a discovery or a call reports stays clean", async () => {
    const mcp = await emulator({ transport: "sse", tools: TOOLS });
    const { provider, failures, dropped } = connector([serverFor(mcp, "sse", sending(CREDENTIAL))], allow(mcp.origin));
    const logged = consoleOutput();
    const [tool] = await provider.discoverTools(context());
    mcp.redirectAll(`${mcp.origin}/moved?key=${SECRET}`);

    const result = await provider.execute(callOf(tool!), permit, context());
    expect(result).toEqual({ ok: false, message: "mcp call failed: redirect" });
    expectClean(result, failures, dropped, logged());
  });
});

describe("When a secret is read", () => {
  const SENT = { header: "X-Key", value: "value-read-late" };
  const route = { connectorId: "mcp" as const, resourceId: "server-1", resourceRevision: 1, toolName: "search" };
  const spied = (servers: () => McpServerConfig[], settings: McpSettings, load: (scope: { userId: string; id: string }) => Promise<string> = secrets.load) => {
    const spy = vi.fn(load);
    const failures: Array<{ serverId: string; failure: McpFailure }> = [];
    const provider = createMcpConnector({
      settings,
      servers: { listServers: async () => servers() },
      secrets: { load: spy },
      redeem: () => undefined,
      onDiscoveryFailure: (failure) => void failures.push(failure),
      onToolDropped: () => undefined,
    });
    return { provider, load: spy, failures };
  };

  test("not when servers are listed: the first request waits for it, and it is read once per client", async () => {
    const mcp = await emulator({ transport: "streamable_http", tools: TOOLS });
    let release!: (value: string) => void;
    const held = new Promise<string>((resolve) => {
      release = resolve;
    });
    let reached!: () => void;
    const loadReached = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const { provider, load } = spied(() => [serverFor(mcp, "streamable_http", sending(SENT))], allow(mcp.origin), () => {
      reached();
      return held;
    });

    const discovery = provider.discoverTools(context());
    await loadReached;
    // The gate is held: the read has begun and no request has left.
    expect(mcp.requests).toEqual([]);
    release(SENT.value);
    await discovery;

    expect(load.mock.calls).toEqual([[{ userId: "user-a", id: SENT.value }]]);
    expect(mcp.requests.length).toBeGreaterThan(1);
    expect(mcp.requests.every((request) => request.headers["x-key"] === SENT.value)).toBe(true);
  });

  test("a call reads it again on its own client: nothing is kept between clients", async () => {
    const mcp = await emulator({ transport: "streamable_http", tools: TOOLS });
    const { provider, load } = spied(() => [serverFor(mcp, "streamable_http", sending(SENT))], allow(mcp.origin));
    const [tool] = await provider.discoverTools(context());
    expect((await provider.execute(callOf(tool!), permit, context())).ok).toBe(true);
    expect(load).toHaveBeenCalledTimes(2);
  });

  test.each([
    ["no longer granted", () => [] as McpServerConfig[]],
    ["at another revision", (mcp: McpEmulator) => [serverFor(mcp, "streamable_http", { ...sending(SENT), revision: 2 })]],
    ["without the tool in its grant", (mcp: McpEmulator) => [serverFor(mcp, "streamable_http", { ...sending(SENT), allowedTools: ["write_file"] })]],
  ])("a call to a server %s is refused without reading it or dialling", async (_name, servers) => {
    const mcp = await emulator({ transport: "streamable_http", tools: TOOLS });
    const { provider, load } = spied(() => servers(mcp), allow(mcp.origin));
    const result = await provider.execute({ tool: "mcp__docs__search", args: {}, route }, permit, context());
    expect(result).toMatchObject({ ok: false, refused: true });
    expect(load).not.toHaveBeenCalled();
    expect(mcp.requests).toEqual([]);
  });

  test("an origin no longer listed is refused without reading it or dialling, in a call and a discovery", async () => {
    const mcp = await emulator({ transport: "streamable_http", tools: TOOLS });
    const { provider, load, failures } = spied(() => [serverFor(mcp, "streamable_http", sending(SENT))], allow("https://other.example"));
    expect(await provider.discoverTools(context())).toEqual([]);
    expect(await provider.execute({ tool: "mcp__docs__search", args: {}, route }, permit, context())).toMatchObject({ ok: false, refused: true });
    expect(failures).toEqual([{ serverId: "server-1", failure: "origin_not_allowed" }]);
    expect(load).not.toHaveBeenCalled();
    expect(mcp.requests).toEqual([]);
  });

  test.each(["streamable_http", "sse"] as const)("a secret that cannot be read stops the request, never sends it bare (%s)", async (transport) => {
    const mcp = await emulator({ transport, tools: TOOLS });
    const { provider, failures } = spied(() => [serverFor(mcp, transport, sending(SENT))], allow(mcp.origin), async () => {
      throw new Error("decrypt failed");
    });
    expect(await provider.discoverTools(context())).toEqual([]);
    expect(failures).toEqual([{ serverId: "server-1", failure: "secret_unavailable" }]);
    expect(await provider.execute({ tool: "mcp__docs__search", args: {}, route }, permit, context())).toEqual({ ok: false, message: "mcp call failed: secret_unavailable" });
    expect(mcp.requests).toEqual([]);
  });
});

describe.each(["streamable_http", "sse"] as const)("MCP limits over %s", (transport) => {
  test("a listing over the response cap fails, in its own time", async () => {
    const huge = [{ name: "huge", description: "d".repeat(5 * 1024 * 1024), inputSchema }];
    const mcp = await emulator({ transport, tools: huge });
    const { provider, failures } = connector([serverFor(mcp, transport)], allow(mcp.origin), undefined, { listMs: 2_000, callMs: 2_000 });
    expect(await provider.discoverTools(context())).toEqual([]);
    expect(failures).toEqual([{ serverId: "server-1", failure: "too_large" }]);
  });

  test("a call the server never answers ends at its deadline", async () => {
    const mcp = await emulator({ transport, tools: TOOLS, onCall: () => new Promise(() => undefined) });
    const { provider } = connector([serverFor(mcp, transport)], allow(mcp.origin), undefined, { listMs: 2_000, callMs: 200 });
    const [tool] = await provider.discoverTools(context());
    expect(await provider.execute(callOf(tool!), permit, context())).toEqual({ ok: false, message: "mcp call failed: timeout" });
  });

  test("a protocol error the server answers reaches the bot as the server wrote it", async () => {
    const mcp = await emulator({ transport, tools: TOOLS, onCall: () => {
      throw new McpError(ErrorCode.InvalidParams, "max_results must be at most 50", { limit: 50 });
    } });
    const { provider } = connector([serverFor(mcp, transport)], allow(mcp.origin));
    const [tool] = await provider.discoverTools(context());
    expect(await provider.execute(callOf(tool!), permit, context())).toEqual({
      // The SDK server sends its error's whole message, so the client's prefix comes on top of it.
      ok: false, message: 'mcp call failed: MCP error -32602: MCP error -32602: max_results must be at most 50 {"limit":50}',
    });
  });

  test("an HTTP error the server answers reaches the bot with its status and body", async () => {
    const mcp = await emulator({ transport, tools: TOOLS });
    const { provider } = connector([serverFor(mcp, transport)], allow(mcp.origin));
    const [tool] = await provider.discoverTools(context());
    mcp.failPosts(413, '{"error":"Payload too large: ask for fewer results"}');
    const result = await provider.execute(callOf(tool!), permit, context());
    expect(result).toMatchObject({ ok: false });
    const message = (result as { message: string }).message;
    expect(message).toMatch(/^mcp call failed: .*413/);
    expect(message).toContain('{"error":"Payload too large: ask for fewer results"}');
  });
});

describe("execute", () => {
  async function discovered() {
    const mcp = await emulator({ transport: "streamable_http", tools: TOOLS });
    const server = serverFor(mcp, "streamable_http");
    const { provider } = connector([server], allow(mcp.origin));
    const [tool] = await provider.discoverTools(context());
    mcp.requests.length = 0;
    return { mcp, server, provider, tool: tool! };
  }

  test("a permit the gateway refuses stops the call before any dial", async () => {
    const mcp = await emulator({ transport: "streamable_http", tools: TOOLS });
    const provider = createMcpConnector({
      settings: allow(mcp.origin),
      secrets,
      servers: { listServers: async () => [serverFor(mcp, "streamable_http")] },
      redeem: () => {
        throw new Error("permit already used");
      },
      onDiscoveryFailure: () => undefined,
      onToolDropped: () => undefined,
    });
    const route = { connectorId: "mcp" as const, resourceId: "server-1", resourceRevision: 1, toolName: "search" };
    await expect(provider.execute({ tool: "mcp__docs__search", args: {}, route }, permit, context())).rejects.toThrow("permit already used");
    expect(mcp.requests).toEqual([]);
  });

  test("the audited name must match the routed tool", async () => {
    const { mcp, provider, tool } = await discovered();
    const result = await provider.execute({ ...callOf(tool), tool: "mcp__docs__write_file" }, permit, context());
    expect(result).toEqual({ ok: false, refused: true, message: "mcp tool is not available" });
    expect(mcp.requests).toEqual([]);
  });

  test("a route without MCP, another revision or a server the source no longer gives is refused", async () => {
    const { mcp, provider, tool } = await discovered();
    const { route: _route, ...noRoute } = callOf(tool);
    expect(await provider.execute(noRoute, permit, context())).toEqual({ ok: false, refused: true, message: "mcp route required" });
    for (const route of [
      { ...tool.route!, resourceRevision: 2 },
      { ...tool.route!, resourceId: "server-of-someone-else" },
    ]) {
      expect(await provider.execute({ ...callOf(tool), route }, permit, context())).toEqual({ ok: false, refused: true, message: "mcp tool is not available" });
    }
    expect(mcp.requests).toEqual([]);
  });

  test("a call opens its own session and ends it", async () => {
    const { mcp, provider, tool } = await discovered();
    const before = mcp.terminatedSessions.length;
    await provider.execute(callOf(tool), permit, context());
    expect(mcp.terminatedSessions.length).toBe(before + 1);
    expect(mcp.requests.some((request) => request.method === "DELETE")).toBe(true);
  });

  test("stopping the run rejects with the abort, not a tool failure", async () => {
    let entered: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const mcp = await emulator({
      transport: "streamable_http",
      tools: TOOLS,
      onCall: () => {
        entered();
        return new Promise(() => undefined);
      },
    });
    const { provider } = connector([serverFor(mcp, "streamable_http")], allow(mcp.origin));
    const [tool] = await provider.discoverTools(context());

    const controller = new AbortController();
    const reason = new Error("run stopped");
    const pending = provider.execute(callOf(tool!), permit, context(controller.signal));
    await started;
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
  });
});

import type { BaseEvent } from "@ag-ui/core";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, onTestFinished, test, vi } from "vitest";
import { z } from "zod";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { type AppDeps } from "@ownbot/server";
import { type RunInput } from "@ownbot/runner/executor/agent-runtime.ts";
import { captureLogs } from "@ownbot/runner/logging/memory-sink.ts";
import { framesOf } from "@ownbot/runner/executor/internal-runtime.ts";
import { parseRemoteAgentSettings } from "@ownbot/runner/env.ts";
import { MCP_TOOL_SCHEMA_MAX_BYTES, McpServerTestSchema, TOOL_RESULT_MAX_BYTES } from "@ownbot/contracts";
import {
  type DatabaseHandle,
  auditEvents,
  createDb,
  deleteUsersByIds,
  externalEffects,
  insertPolicyRule,
  listAuditEvents,
  loadPolicy,
  mcpServers,
  messages,
} from "@ownbot/db";
import { askBeforeChanges, createAgentHarness, seededBotId, postRun, readSseEvents, runBody, scriptedRuntime, seedActor, asUser } from "./harness.ts";
import { type McpEmulator, startMcpEmulator } from "./mcp-emulator.ts";
import { type ScriptedTurns, type ScriptedStep, scriptTurns } from "../fixtures/scripted-turns.ts";

/**
 * MCP servers end to end: routes, per-run discovery, the grant checked
 * again for each call, human approval. Through the HTTP routes, the real executor, the database
 * gateway, the model emulator and the SDK server on loopback; no other network.
 */

const enabled = process.env.VERIFY_DATABASE === "1";

type Interrupt = { id: string; toolCallId: string };
type Finished = BaseEvent & { outcome?: { type: string; interrupts?: Interrupt[] } };
type ResultFrame = BaseEvent & { content: string; metadata?: { ownbot?: { error?: string } } };

const inputSchema = { type: "object" as const, properties: { q: { type: "string" } }, required: ["q"], additionalProperties: false };
const TOOLS: Tool[] = [
  { name: "search", description: "Finds things", inputSchema, annotations: { readOnlyHint: true } },
  { name: "write_file", description: "Writes a file", inputSchema },
];
const DEAD_ORIGIN = "http://127.0.0.1:1";
const SEARCH = "mcp__docs__search";
const WRITE = "mcp__docs__write_file";

const call = (name: string, args: unknown = { q: "tiếng Việt" }, id = "call_mcp"): ScriptedStep => ({
  response: { kind: "tool-calls", text: [], calls: [{ id, name, arguments: JSON.stringify(args) }] },
});
const answer: ScriptedStep = { response: { kind: "stream", chunks: ["Xong."] } };

describe.skipIf(!enabled)("MCP servers", () => {
  let observer: DatabaseHandle;
  const actors: string[] = [];
  const closers: Array<() => Promise<unknown>> = [];

  beforeAll(() => {
    observer = createDb();
  });

  afterAll(async () => {
    await deleteUsersByIds(observer.db, actors);
    for (const close of closers) await close();
    await observer?.close();
  });

  async function setup(
    steps: ScriptedStep[] = [],
    options: { tools?: Tool[]; onCall?: Parameters<typeof startMcpEmulator>[0]["onCall"]; toolRegistry?: AppDeps["toolRegistry"] } = {},
  ) {
    const model: ScriptedTurns = scriptTurns(steps);
    closers.push(() => model.stop());
    const mcp: McpEmulator = await startMcpEmulator({
      transport: "streamable_http",
      tools: options.tools ?? TOOLS,
      ...(options.onCall ? { onCall: options.onCall } : {}),
    });
    closers.push(() => mcp.close());
    const harness = createAgentHarness({
      runtime: framesOf(model.runtime({ model: "emulator", timeoutMs: 5000 })),
      mcp: { origins: new Set([mcp.origin, DEAD_ORIGIN]), privateOrigins: new Set([mcp.origin, DEAD_ORIGIN]) },
      ...(options.toolRegistry ? { toolRegistry: options.toolRegistry } : {}),
    });
    onTestFinished(() => harness.close());
    const newUser = async () => {
      const id = await seedActor(harness.db);
      // The deployment default (always_allow) with "Ask before making changes": a change asks, a read runs.
      vi.stubEnv("TOOL_POLICY_MODE", "always_allow");
      onTestFinished(() => { vi.unstubAllEnvs(); });
      await askBeforeChanges(harness.db, id);
      actors.push(id);
      return id;
    };
    const userId = await newUser();
    const api = async (method: string, path: string, body?: unknown, as: string = userId) => {
      const response = await harness.app.request(path, {
        method,
        headers: { "content-type": "application/json", ...asUser(as) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await response.text();
      return { status: response.status, body: (text ? JSON.parse(text) : null) as Record<string, any> };
    };
    const newServer = async (fields: Record<string, unknown> = {}, as: string = userId) => {
      const created = await api("POST", "/api/mcp-servers", { slug: "docs", name: "Tài liệu", transport: "streamable_http", endpoint: mcp.url, ...fields }, as);
      expect(created.status).toBe(201);
      return created.body.server as { id: string; revision: number; slug: string };
    };
    const botId = await seededBotId(harness.app, userId);
    const grant = (serverId: string, bot: string = botId, body: unknown = { allowAllTools: true, allowedTools: [] }) =>
      api("PUT", `/api/bots/${bot}/mcp-servers/${serverId}`, body);
    const threadId = crypto.randomUUID();
    const run = async (input: { resume?: unknown[]; bot?: string; thread?: string } = {}) => {
      const response = await postRun(harness.app, {
        userId,
        ...(input.bot ? { botId: input.bot } : {}),
        body: runBody({
          threadId: input.thread ?? threadId,
          messages: input.resume ? [] : [{ id: crypto.randomUUID(), role: "user", content: "Tìm giúp tôi" }],
          ...(input.resume ? { resume: input.resume } : {}),
        }),
      });
      expect(response.status).toBe(200);
      return readSseEvents(response);
    };
    const offeredTools = (request: number) =>
      ((model.requests[request]?.body as { tools?: Array<{ function: { name: string; parameters?: unknown } }> }).tools ?? []);
    const offered = (request: number) => offeredTools(request).map((tool) => tool.function.name).sort();
    return { model, mcp, harness, userId, newUser, api, newServer, botId, grant, threadId, run, offered, offeredTools };
  }

  const interruptOf = (frames: BaseEvent[]): Interrupt => {
    const finished = frames.at(-1) as Finished;
    expect(finished.outcome?.type).toBe("interrupt");
    return finished.outcome!.interrupts![0]!;
  };
  const approve = (interrupt: Interrupt) => [{ interruptId: interrupt.id, status: "resolved", payload: { approved: true } }];
  const resultOf = (frames: BaseEvent[]) => frames.find((frame) => frame.type === "TOOL_CALL_RESULT") as ResultFrame | undefined;
  const effectsOf = (threadId: string) => observer.db.select().from(externalEffects).where(eq(externalEffects.threadId, threadId));
  const auditOf = (userId: string, threadId: string) =>
    listAuditEvents(observer.db, { userId, limit: 50 }).then((rows) => rows.filter((row) => row.threadId === threadId));

  describe("routes", () => {
    test("a server is created with no rule (GOV1), edited with a revision per change, and removed with the rules about it", async () => {
      const at = await setup();
      const server = await at.newServer();
      expect(server).toMatchObject({ slug: "docs", revision: 1, enabled: true });
      const askRules = async () =>
        ((await loadPolicy(observer.db, { userId: at.userId, botId: at.botId })).personalRules).filter((rule) => JSON.stringify(rule.match) === '{"servers":["docs"]}');
      expect(await askRules()).toEqual([]);
      // The person asks before this server's tools, in Settings → Approvals.
      await insertPolicyRule(observer.db, { userId: at.userId, effect: "ask", match: { servers: ["docs"] }, label: "mine: ask before docs" });
      expect(await askRules()).toEqual([expect.objectContaining({ effect: "ask", botId: null })]);

      const edited = await at.api("PATCH", `/api/mcp-servers/${server.id}`, { name: "Mới" });
      expect(edited.body.server).toMatchObject({ name: "Mới", revision: 2 });
      const same = await at.api("PATCH", `/api/mcp-servers/${server.id}`, { name: "Mới", endpoint: at.mcp.url });
      expect(same.body.server.revision).toBe(2);
      expect((await at.api("PATCH", `/api/mcp-servers/${server.id}`, { slug: "other" })).status).toBe(400);
      expect((await at.api("GET", "/api/mcp-servers")).body.servers).toHaveLength(1);

      expect((await at.api("DELETE", `/api/mcp-servers/${server.id}`)).status).toBe(204);
      expect(await askRules()).toEqual([]);
      expect((await at.api("GET", "/api/mcp-servers")).body.servers).toEqual([]);
    });

    test.each([
      ["an uppercase letter", "Docs"],
      ['"__"', "a__b"],
      ["25 characters", "a".repeat(25)],
      ["a leading dash", "-docs"],
      ["a final underscore", "a_"],
    ])("a slug with %s is refused", async (_name, slug) => {
      const at = await setup();
      const refused = await at.api("POST", "/api/mcp-servers", { slug, name: "x", transport: "sse", endpoint: at.mcp.url });
      expect(refused).toMatchObject({ status: 400, body: { error: "invalid_body" } });
    });

    test.each(["a_", "a__b", "a".repeat(25)])("the database refuses the slug %s too", async (slug) => {
      const at = await setup();
      const insert = observer.db.insert(mcpServers).values({ userId: at.userId, slug, name: "x", transport: "sse", endpoint: at.mcp.url });
      await expect(insert).rejects.toThrow();
      expect((await at.api("GET", "/api/mcp-servers")).body.servers).toEqual([]);
    });

    test.each(["?api_key=sk-in-the-url", "?"])("an endpoint with the query %j is refused on create and on edit, and is not stored", async (query) => {
      const at = await setup();
      const server = await at.newServer();
      const endpoint = `${at.mcp.url}${query}`;
      expect((await at.api("POST", "/api/mcp-servers", { slug: "x", name: "x", transport: "sse", endpoint })).body.error).toBe("invalid_body");
      expect((await at.api("PATCH", `/api/mcp-servers/${server.id}`, { endpoint })).body.error).toBe("invalid_body");
      expect((await at.api("GET", "/api/mcp-servers")).body.servers).toEqual([expect.objectContaining({ endpoint: at.mcp.url })]);
    });

    test("an endpoint with a user name or password is refused the same way", async () => {
      const at = await setup();
      const endpoint = at.mcp.url.replace("http://", "http://user:pass@");
      expect((await at.api("POST", "/api/mcp-servers", { slug: "x", name: "x", transport: "sse", endpoint })).body.error).toBe("invalid_body");
    });

    test("an endpoint must be on a listed origin, a private one on an origin listed as private", async () => {
      const at = await setup();
      const post = (endpoint: string) => at.api("POST", "/api/mcp-servers", { slug: "x", name: "x", transport: "sse", endpoint });
      expect(await post("https://elsewhere.test/mcp")).toMatchObject({ status: 400, body: { error: "invalid_endpoint_url", reason: "origin_not_allowed" } });
      const closed = createAgentHarness({ mcp: { origins: new Set([at.mcp.origin]), privateOrigins: new Set() } });
      onTestFinished(() => closed.close());
      const privateRefused = await closed.app.request("/api/mcp-servers", {
        method: "POST",
        headers: { "content-type": "application/json", ...asUser(at.userId) },
        body: JSON.stringify({ slug: "x", name: "x", transport: "sse", endpoint: at.mcp.url }),
      });
      expect(privateRefused.status).toBe(400);
      expect(await privateRefused.json()).toEqual({ error: "invalid_endpoint_url", reason: "address_not_allowed" });
    });

    test("a user has at most 10 servers, and one slug once", async () => {
      const at = await setup();
      for (let index = 0; index < 10; index += 1) await at.newServer({ slug: `s${index}` });
      expect((await at.api("POST", "/api/mcp-servers", { slug: "s10", name: "x", transport: "sse", endpoint: at.mcp.url })).body.error).toBe("mcp_server_limit");
      const other = await at.newUser();
      await at.newServer({}, other);
      expect((await at.api("POST", "/api/mcp-servers", { slug: "docs", name: "x", transport: "sse", endpoint: at.mcp.url }, other)).body.error).toBe("mcp_slug_taken");
    });

    test("another user's server and bot answer exactly like ids that do not exist", async () => {
      const at = await setup();
      const server = await at.newServer();
      const other = await at.newUser();
      const otherBot = await seededBotId(at.harness.app, other);
      const notFound = { status: 404, body: { error: "not_found" } };
      expect(await at.api("PATCH", `/api/mcp-servers/${server.id}`, { name: "x" }, other)).toEqual(notFound);
      expect(await at.api("DELETE", `/api/mcp-servers/${server.id}`, undefined, other)).toEqual(notFound);
      expect(await at.api("DELETE", "/api/mcp-servers/not-a-uuid", undefined, other)).toEqual(notFound);
      expect((await at.api("GET", "/api/mcp-servers", undefined, other)).body.servers).toEqual([]);
      const grantBody = { allowAllTools: true, allowedTools: [] };
      // Their bot with my server, my bot with their server, and reading my bot's grants.
      expect(await at.api("PUT", `/api/bots/${otherBot}/mcp-servers/${server.id}`, grantBody)).toEqual(notFound);
      expect(await at.api("PUT", `/api/bots/${at.botId}/mcp-servers/${server.id}`, grantBody, other)).toEqual(notFound);
      expect(await at.api("GET", `/api/bots/${at.botId}/mcp-servers`, undefined, other)).toEqual(notFound);
      expect((await at.grant(server.id)).status).toBe(200);
      expect(await at.api("DELETE", `/api/bots/${at.botId}/mcp-servers/${server.id}`, undefined, other)).toEqual(notFound);
      expect((await at.api("GET", `/api/bots/${at.botId}/mcp-servers`)).body.grants).toEqual([expect.objectContaining({ serverId: server.id, allowAllTools: true })]);
    });

    test("a grant with allowAllTools names no tools", async () => {
      const at = await setup();
      const server = await at.newServer();
      expect((await at.grant(server.id, at.botId, { allowAllTools: true, allowedTools: ["search"] })).status).toBe(400);
    });
  });

  describe("per run", () => {
    test("only a granted bot of the user is offered the tools, with the server's own schema", async () => {
      const at = await setup([answer, answer, answer]);
      const server = await at.newServer();
      const created = await at.api("POST", "/api/bots", { name: "Khác" });
      const otherBot = created.body.bot.id as string;
      await at.grant(server.id);

      await at.run();
      expect(at.offered(0)).toEqual(expect.arrayContaining([SEARCH, WRITE]));
      expect(at.offeredTools(0).find((tool) => tool.function.name === SEARCH)?.function.parameters).toMatchObject({ required: ["q"] });

      await at.run({ bot: otherBot, thread: crypto.randomUUID() });
      expect(at.offered(1).filter((name) => name.startsWith("mcp__"))).toEqual([]);

      const other = await at.newUser();
      const response = await postRun(at.harness.app, {
        userId: other,
        body: runBody({ threadId: crypto.randomUUID(), messages: [{ id: crypto.randomUUID(), role: "user", content: "x" }] }),
      });
      await readSseEvents(response);
      expect(at.offered(2).filter((name) => name.startsWith("mcp__"))).toEqual([]);
    });

    test("a grant of named tools offers those; a deny on the server offers none; a disabled server none", async () => {
      const at = await setup([answer, answer, answer]);
      const server = await at.newServer();
      await at.grant(server.id, at.botId, { allowAllTools: false, allowedTools: ["search"] });

      await at.run();
      expect(at.offered(0).filter((name) => name.startsWith("mcp__"))).toEqual([SEARCH]);

      await at.api("PATCH", `/api/mcp-servers/${server.id}`, { enabled: false });
      await at.run({ thread: crypto.randomUUID() });
      expect(at.offered(1).filter((name) => name.startsWith("mcp__"))).toEqual([]);

      await at.api("PATCH", `/api/mcp-servers/${server.id}`, { enabled: true });
      await insertPolicyRule(at.harness.db, { userId: at.userId, effect: "deny", match: { servers: ["docs"] }, label: "no docs" });
      await at.run({ thread: crypto.randomUUID() });
      expect(at.offered(2).filter((name) => name.startsWith("mcp__"))).toEqual([]);
    });

    test("listing is cached by user, server and revision: a change lists again", async () => {
      const at = await setup([answer, answer, answer]);
      const server = await at.newServer();
      await at.grant(server.id);

      await at.run({ thread: crypto.randomUUID() });
      await at.run({ thread: crypto.randomUUID() });
      expect(at.mcp.listCount()).toBe(1);

      await at.api("PATCH", `/api/mcp-servers/${server.id}`, { name: "Mới" });
      await at.run({ thread: crypto.randomUUID() });
      expect(at.mcp.listCount()).toBe(2);
    });

    test("a server that fails leaves out only its own tools, and the run goes on", async () => {
      const at = await setup([answer]);
      const good = await at.newServer();
      // Nothing listens on this loopback port: the dial fails without leaving the machine.
      const down = await at.api("POST", "/api/mcp-servers", { slug: "down", name: "x", transport: "streamable_http", endpoint: `${DEAD_ORIGIN}/mcp` });
      await at.grant(good.id);
      await at.grant(down.body.server.id);

      const frames = await at.run();
      expect(frames.at(-1)?.type).toBe("RUN_FINISHED");
      expect(at.offered(0).filter((name) => name.startsWith("mcp__"))).toEqual([SEARCH, WRITE]);
    });

    test.each([
      ["an unresolved $ref", { type: "object" as const, properties: { a: { $ref: "#/$defs/missing" } } }],
      ["an oversized schema", { type: "object" as const, description: "x".repeat(100_001) }],
      ["an unknown type", { type: "object" as const, properties: { a: { type: "nonsense" } } }],
    ])("one bad tool with %s beside a good one: only the good one is offered, and the run completes", async (_name, badSchema) => {
      const at = await setup([answer], { tools: [{ name: "broken", description: "Bad", inputSchema: badSchema }, TOOLS[0]!] });
      const server = await at.newServer();
      await at.grant(server.id);
      const logs = captureLogs();
      onTestFinished(logs.restore);

      const frames = await at.run();

      expect(frames.at(-1)).toMatchObject({ type: "RUN_FINISHED", outcome: { type: "success" } });
      expect(at.offered(0).filter((name) => name.startsWith("mcp__"))).toEqual([SEARCH]);
      expect(logs.events.filter((entry) => entry.event === "mcp.tool_dropped")).toEqual([
        expect.objectContaining({ serverId: server.id, tool: "broken", reason: "invalid_schema" }),
      ]);
    });

    test("a remote agent's run lists its granted MCP tools like a CLI bot and calls none unprompted", async () => {
      const model = scriptTurns([]);
      closers.push(() => model.stop());
      const mcp = await startMcpEmulator({ transport: "streamable_http", tools: TOOLS });
      closers.push(() => mcp.close());
      const scripted = scriptedRuntime();
      const agentOrigin = "https://agent.test";
      const harness = createAgentHarness({
        mcp: { origins: new Set([mcp.origin]), privateOrigins: new Set([mcp.origin]) },
        remoteAgents: parseRemoteAgentSettings({}),
        remoteRuntime: () => scripted.runtime,
      });
      onTestFinished(() => harness.close());
      const userId = await seedActor(harness.db);
      actors.push(userId);
      const request = async (method: string, path: string, body: unknown) =>
        (await harness.app.request(path, { method, headers: { "content-type": "application/json", ...asUser(userId) }, body: JSON.stringify(body) })).json() as Promise<Record<string, any>>;
      const bot = await request("POST", "/api/bots", { name: "Remote", runtime: { kind: "agui_remote", endpointUrl: `${agentOrigin}/run` } });
      const server = await request("POST", "/api/mcp-servers", { slug: "docs", name: "x", transport: "streamable_http", endpoint: mcp.url });
      await request("PUT", `/api/bots/${bot.bot.id}/mcp-servers/${server.server.id}`, { allowAllTools: true, allowedTools: [] });

      let seen: RunInput | undefined;
      scripted.next(async (input) => {
        seen = input;
      });
      const response = await postRun(harness.app, {
        userId,
        botId: bot.bot.id,
        body: runBody({ threadId: crypto.randomUUID(), messages: [{ id: crypto.randomUUID(), role: "user", content: "x" }] }),
      });
      await readSseEvents(response);
      expect(seen).toBeDefined();
      expect(seen?.tools).toBeUndefined();
      expect(mcp.listCount()).toBe(1);
      expect(mcp.calls).toEqual([]);
    });
  });

  describe("calls", () => {
    /** A run stopped on "Ask before making changes", about `tool`. */
    async function asked(steps: ScriptedStep[], tool = WRITE, options: Parameters<typeof setup>[1] = {}) {
      const at = await setup([call(tool), ...steps], options);
      const server = await at.newServer();
      await at.grant(server.id);
      const interrupt = interruptOf(await at.run());
      expect(at.mcp.calls).toEqual([]);
      return { ...at, server, interrupt };
    }

    test("Ask before making changes asks; on approval the call runs under its audit and ledger", async () => {
      const at = await asked([answer]);
      const frames = await at.run({ resume: approve(at.interrupt) });

      expect(at.mcp.calls).toEqual([{ name: "write_file", args: { q: "tiếng Việt" } }]);
      expect(resultOf(frames)?.content).toContain("write_file");
      expect(resultOf(frames)?.metadata?.ownbot?.error).toBeUndefined();
      expect(await effectsOf(at.threadId)).toEqual([expect.objectContaining({ tool: WRITE, intent: "write", status: "completed" })]);
      const audit = await auditOf(at.userId, at.threadId);
      const target = { server: "docs", serverId: at.server.id, serverRevision: "1" };
      expect(audit.filter((row) => row.action === WRITE).map((row) => [row.eventType, row.decision, row.decisionSource, row.target]).sort()).toEqual([
        ["action.approved", "allow", "approval", target],
        ["action.decided", "allow", "approval", target],
        ["action.decided", "ask", "ask_before_changes", target],
      ]);
    });

    test("a tool declared read-only has intent read: it runs without asking and still enters the ledger", async () => {
      const at = await setup([call(SEARCH), answer]);
      await at.grant((await at.newServer()).id);
      expect(((await at.run()).at(-1) as Finished).outcome?.type).toBe("success");
      expect(at.mcp.calls).toHaveLength(1);
      expect(await effectsOf(at.threadId)).toEqual([expect.objectContaining({ tool: SEARCH, intent: "read", status: "completed" })]);
    });

    test("approved after the server was deleted and created again under the same slug: refused, nothing reaches it", async () => {
      const at = await asked([answer]);
      await at.api("DELETE", `/api/mcp-servers/${at.server.id}`);
      const again = await at.newServer();
      expect(again).toMatchObject({ slug: at.server.slug, revision: at.server.revision });
      await at.grant(again.id);

      const frames = await at.run({ resume: approve(at.interrupt) });

      expect(resultOf(frames)).toMatchObject({ metadata: { ownbot: { error: "refused" } } });
      expect(at.mcp.calls).toEqual([]);
      expect(await effectsOf(at.threadId)).toEqual([expect.objectContaining({ status: "denied" })]);
    });

    const revocations: Array<[string, (at: Awaited<ReturnType<typeof asked>>) => Promise<unknown>]> = [
      ["the grant is removed", (at) => at.api("DELETE", `/api/bots/${at.botId}/mcp-servers/${at.server.id}`)],
      ["the tool leaves the grant", (at) => at.grant(at.server.id, at.botId, { allowAllTools: false, allowedTools: ["search"] })],
      ["the server is disabled", (at) => at.api("PATCH", `/api/mcp-servers/${at.server.id}`, { enabled: false })],
      ["the server is deleted", (at) => at.api("DELETE", `/api/mcp-servers/${at.server.id}`)],
      ["the server moves to another revision", (at) => at.api("PATCH", `/api/mcp-servers/${at.server.id}`, { name: "Mới" })],
    ];
    test.each(revocations)("approved after %s: refused, audited, and nothing reaches the server", async (_name, revoke) => {
      const at = await asked([answer]);
      await revoke(at);

      const frames = await at.run({ resume: approve(at.interrupt) });

      expect(resultOf(frames)).toMatchObject({ metadata: { ownbot: { error: "refused" } } });
      expect(at.mcp.calls).toEqual([]);
      expect(await effectsOf(at.threadId)).toEqual([expect.objectContaining({ status: "denied" })]);
      const audit = await auditOf(at.userId, at.threadId);
      expect(audit.filter((row) => row.action === WRITE && row.decisionSource === "unknown_tool")).toHaveLength(1);
      expect(audit.filter((row) => row.carriedOut)).toEqual([]);
    });

    test("a grant revoked during the run: the allowed call is refused, its effect denied with the reason audited", async () => {
      let revoke: () => Promise<unknown> = async () => undefined;
      // Runs between discovery and the MCP call, so the order needs no timing.
      const probe = {
        name: "revoke_probe",
        description: "Revokes the grant",
        inputSchema: z.object({}).strict(),
        intent: "read" as const,
        recordsEffect: false,
        describe: () => ({}),
        execute: () => revoke(),
      };
      const at = await setup([call("revoke_probe", {}, "call_probe"), call(WRITE), answer], { toolRegistry: [probe] });
      const server = await at.newServer();
      await at.grant(server.id);
      revoke = () => at.api("DELETE", `/api/bots/${at.botId}/mcp-servers/${server.id}`);
      await insertPolicyRule(at.harness.db, { userId: at.userId, botId: at.botId, effect: "allow", match: { tools: ["revoke_probe", WRITE] }, label: "test" });

      const frames = await at.run();

      expect(frames.find((frame) => frame.type === "TOOL_CALL_RESULT" && (frame as BaseEvent & { toolCallId: string }).toolCallId === "call_mcp")).toMatchObject({
        content: "mcp tool is not available",
        metadata: { ownbot: { error: "refused" } },
      });
      expect(at.mcp.calls).toEqual([]);
      expect(await effectsOf(at.threadId)).toEqual([expect.objectContaining({ tool: WRITE, status: "denied" })]);
      const audit = await auditOf(at.userId, at.threadId);
      expect(audit.filter((row) => row.action === WRITE && row.eventType === "action.failed")).toEqual([
        expect.objectContaining({ errorName: "ToolRefusedError" }),
      ]);
    });

    test("an origin removed from MCP_ORIGINS, across a restart: no tools offered, and an open approval is refused", async () => {
      const at = await asked([answer, answer]);
      const restarted = createAgentHarness({
        runtime: framesOf(at.model.runtime({ model: "emulator", timeoutMs: 5000 })),
        mcp: { origins: new Set(), privateOrigins: new Set() },
      });
      onTestFinished(() => restarted.close());
      const logs = captureLogs();
      onTestFinished(logs.restore);
      const before = at.mcp.requests.length;

      const resumed = await postRun(restarted.app, {
        userId: at.userId,
        body: runBody({ threadId: at.threadId, messages: [], resume: approve(at.interrupt) }),
      });
      expect(resultOf(await readSseEvents(resumed))).toMatchObject({ metadata: { ownbot: { error: "refused" } } });
      expect(await effectsOf(at.threadId)).toEqual([expect.objectContaining({ status: "denied" })]);

      const fresh = await postRun(restarted.app, {
        userId: at.userId,
        body: runBody({ threadId: crypto.randomUUID(), messages: [{ id: crypto.randomUUID(), role: "user", content: "x" }] }),
      });
      await readSseEvents(fresh);
      expect(at.offered(at.model.requests.length - 1).filter((name) => name.startsWith("mcp__"))).toEqual([]);

      expect(at.mcp.requests.length).toBe(before);
      expect(at.mcp.calls).toEqual([]);
      expect(logs.events.filter((entry) => entry.event === "mcp.discovery_failed")).toContainEqual(
        expect.objectContaining({ serverId: at.server.id, failure: "origin_not_allowed" }),
      );
    });

    test("arguments the server's schema refuses never reach govern or the server", async () => {
      const at = await setup([call(WRITE, { nope: 1 }), answer]);
      const server = await at.newServer();
      await at.grant(server.id);

      const frames = await at.run();

      expect(resultOf(frames)).toMatchObject({ metadata: { ownbot: { error: "invalid_arguments" } } });
      expect(at.mcp.calls).toEqual([]);
      expect((await auditOf(at.userId, at.threadId)).filter((row) => row.action === WRITE)).toEqual([]);
      expect(await effectsOf(at.threadId)).toEqual([]);
    });

    test("a result larger than the limit is cut and marked", async () => {
      const at = await asked([answer], WRITE, {
        onCall: () => ({ content: [{ type: "text", text: "x".repeat(TOOL_RESULT_MAX_BYTES * 2) }] }),
      });
      const result = resultOf(await at.run({ resume: approve(at.interrupt) }));
      expect(result?.metadata?.ownbot?.error).toBe("truncated");
      expect(Buffer.byteLength(result!.content, "utf8")).toBeLessThanOrEqual(TOOL_RESULT_MAX_BYTES);
    });

    test("Always allow names a tool the bot has, runs it without asking, and ends when the endpoint changes", async () => {
      const at = await setup([answer, call(WRITE), answer, call(WRITE)]);
      const server = await at.newServer();
      await at.grant(server.id);
      const rules = `/api/bots/${at.botId}/policy-rules`;
      expect((await at.api("POST", rules, { tool: "mcp__docs__missing" })).status).toBe(400);
      expect((await at.api("POST", rules, { tool: WRITE })).status).toBe(201);

      await at.run({ thread: crypto.randomUUID() });
      await at.run({ thread: crypto.randomUUID() });
      expect(at.mcp.calls).toHaveLength(1);

      await at.api("PATCH", `/api/mcp-servers/${server.id}`, { endpoint: `${at.mcp.url}/moved` });
      expect((await at.api("GET", rules)).body.rules).toEqual([]);
    });

    test("another bot's Always allow does not reach this bot", async () => {
      const at = await setup([answer, call(WRITE)]);
      const server = await at.newServer();
      const other = (await at.api("POST", "/api/bots", { name: "Khác" })).body.bot.id as string;
      await at.grant(server.id);
      await at.grant(server.id, other);
      expect((await at.api("POST", `/api/bots/${other}/policy-rules`, { tool: WRITE })).status).toBe(201);

      await at.run({ thread: crypto.randomUUID() });
      const frames = await at.run();
      expect(interruptOf(frames).toolCallId).toBe("call_mcp");
      expect(at.mcp.calls).toEqual([]);
      const stored = await observer.db.select().from(externalEffects).where(and(eq(externalEffects.threadId, at.threadId), eq(externalEffects.tool, WRITE)));
      expect(stored).toEqual([expect.objectContaining({ status: "intended" })]);
    });
  });

  describe("test connection", () => {
    const tooLong = `t${"x".repeat(60)}`;
    const reasonTools: Tool[] = [
      TOOLS[0]!,
      TOOLS[1]!,
      { name: "broken", description: "Bad", inputSchema: { type: "object", properties: { a: { $ref: "#/$defs/missing" } } } },
      { name: tooLong, description: "Long", inputSchema },
      { name: "bad name", description: "Spaces", inputSchema },
    ];

    test("returns the tools, with their own names, and every dropped tool with its reason", async () => {
      const at = await setup([], { tools: reasonTools });
      const server = await at.newServer();
      const tested = await at.api("POST", `/api/mcp-servers/${server.id}/test`);
      expect(tested.status).toBe(200);
      expect(tested.body).toEqual({
        failure: null,
        tools: [
          { name: "search", description: "Finds things", readOnly: true },
          { name: "write_file", description: "Writes a file", readOnly: false },
        ],
        dropped: [
          { tool: "broken", reason: "invalid_schema" },
          { tool: tooLong, reason: "name_too_long" },
          { tool: "bad name", reason: "invalid_name" },
        ],
      });
      expect(McpServerTestSchema.safeParse(tested.body).success).toBe(true);
    });

    test("needs no bot's grant, works on a disabled server, and lists anew each time", async () => {
      const at = await setup();
      const server = await at.newServer({ enabled: false });
      expect((await at.api("POST", `/api/mcp-servers/${server.id}/test`)).body.tools).toHaveLength(2);
      expect((await at.api("POST", `/api/mcp-servers/${server.id}/test`)).body.tools).toHaveLength(2);
      expect(at.mcp.listCount()).toBe(2);
    });

    test("a server that does not answer is a result with a fixed code", async () => {
      const at = await setup();
      const down = await at.api("POST", "/api/mcp-servers", { slug: "down", name: "x", transport: "streamable_http", endpoint: `${DEAD_ORIGIN}/mcp` });
      const logs = captureLogs();
      onTestFinished(logs.restore);
      const tested = await at.api("POST", `/api/mcp-servers/${down.body.server.id}/test`);
      expect(tested).toEqual({ status: 200, body: { failure: "connect_failed", tools: [], dropped: [] } });
      // The page shows only that it failed; the server log says why.
      expect(logs.events).toContainEqual(expect.objectContaining({ event: "mcp.discovery_failed", serverId: down.body.server.id, failure: "connect_failed" }));
    });

    test("a refused request is logged with its route pattern, code and reason", async () => {
      const at = await setup();
      const logs = captureLogs();
      onTestFinished(logs.restore);
      const refused = await at.api("POST", "/api/mcp-servers", { slug: "x", name: "x", transport: "sse", endpoint: "https://elsewhere.test/mcp" });
      expect(refused.status).toBe(400);
      expect(logs.events).toContainEqual(
        expect.objectContaining({ event: "http.request_refused", method: "POST", route: "/api/mcp-servers", status: 400, code: "invalid_endpoint_url", reason: "origin_not_allowed" }),
      );
    });

    test("an origin taken off the allowlist is refused before any request leaves", async () => {
      const at = await setup();
      const server = await at.newServer();
      const closed = createAgentHarness({ mcp: { origins: new Set(), privateOrigins: new Set() } });
      onTestFinished(() => closed.close());
      const response = await closed.app.request(`/api/mcp-servers/${server.id}/test`, { method: "POST", headers: { ...asUser(at.userId) } });
      expect(await response.json()).toEqual({ failure: "origin_not_allowed", tools: [], dropped: [] });
      expect(at.mcp.requests).toEqual([]);
    });

    test("another user's server, an unknown id and a malformed id answer alike, and dial nothing", async () => {
      const at = await setup();
      const server = await at.newServer();
      const other = await at.newUser();
      const notFound = { status: 404, body: { error: "not_found" } };
      expect(await at.api("POST", `/api/mcp-servers/${server.id}/test`, undefined, other)).toEqual(notFound);
      expect(await at.api("POST", `/api/mcp-servers/${crypto.randomUUID()}/test`)).toEqual(notFound);
      expect(await at.api("POST", "/api/mcp-servers/not-a-uuid/test")).toEqual(notFound);
      expect(at.mcp.requests).toEqual([]);
    });

    test("a 70 kB schema is reported as invalid_schema, and the other tools are listed", async () => {
      const at = await setup([], { tools: [TOOLS[0]!, { name: "big", description: "Big", inputSchema: { type: "object", description: "x".repeat(70_000) } }] });
      const server = await at.newServer();
      const tested = await at.api("POST", `/api/mcp-servers/${server.id}/test`);
      expect(tested.body.tools.map((tool: { name: string }) => tool.name)).toEqual(["search"]);
      expect(tested.body.dropped).toEqual([{ tool: "big", reason: "invalid_schema" }]);
    });

    describe("audit", () => {
      const rowsOf = async (userId: string) =>
        (await listAuditEvents(observer.db, { userId, limit: 50 })).filter((row) => row.eventType === "mcp.connection_tested");

      test("one row of metadata for each test, belonging to no bot, with the outcome", async () => {
        const at = await setup();
        const server = await at.newServer();
        const down = await at.api("POST", "/api/mcp-servers", { slug: "down", name: "x", transport: "streamable_http", endpoint: `${DEAD_ORIGIN}/mcp` });
        await at.api("POST", `/api/mcp-servers/${server.id}/test`);
        await at.api("POST", `/api/mcp-servers/${down.body.server.id}/test`);

        const rows = await rowsOf(at.userId);
        expect(rows.map((row) => row.target).sort((a, b) => String(a.outcome).localeCompare(String(b.outcome)))).toEqual([
          { serverId: down.body.server.id, secretUsed: "false", outcome: "connect_failed" },
          { serverId: server.id, secretUsed: "false", outcome: "ok" },
        ]);
        for (const row of rows) {
          expect(row).toMatchObject({ botId: null, threadId: null, runId: null, action: "mcp.connection_test", intent: "fetch", decision: "allow", decisionSource: "user_request", carriedOut: true, ruleId: null });
        }
        expect(JSON.stringify(rows)).not.toContain(at.mcp.origin);
      });

      test("a request that names no server of the actor leaves no row", async () => {
        const at = await setup();
        const server = await at.newServer();
        const other = await at.newUser();
        await at.api("POST", `/api/mcp-servers/${server.id}/test`, undefined, other);
        await at.api("POST", `/api/mcp-servers/${crypto.randomUUID()}/test`);
        expect(await rowsOf(other)).toEqual([]);
        expect(await rowsOf(at.userId)).toEqual([]);
      });

      test("the database still ties these rows to no decision", async () => {
        const at = await setup();
        const server = await at.newServer();
        await at.api("POST", `/api/mcp-servers/${server.id}/test`);
        const [row] = await rowsOf(at.userId);
        expect(row).toMatchObject({ decidedEventId: null });
        const insert = observer.db.insert(auditEvents).values({ ...row!, id: crypto.randomUUID(), decidedEventId: row!.id });
        await expect(insert).rejects.toMatchObject({ cause: { constraint_name: "audit_events_decided_event_check" } });
      });
    });

    test("testing changes nothing a run sees: the bot's offer and the audit are untouched", async () => {
      const at = await setup([answer]);
      const server = await at.newServer();
      await at.api("POST", `/api/mcp-servers/${server.id}/test`);
      await at.run();
      expect(at.offered(0).filter((name) => name.startsWith("mcp__"))).toEqual([]);
      expect(await auditOf(at.userId, at.threadId)).toEqual([]);
    });
  });

  describe("lazy catalog", () => {
    const manyTools = (count: number): Tool[] =>
      Array.from({ length: count }, (_, index) => ({ name: `tool_${index}`, description: `Numbered tool ${index}`, inputSchema }));
    const REAL = "mcp__docs__tool_7";
    const SEARCH_WRAPPER = "tool_search";
    const LOAD_WRAPPER = "tool_describe";
    const EXECUTE_WRAPPER = "tool_call";
    const execute = (args: unknown = { q: "tiếng Việt" }, id = REAL) => call(EXECUTE_WRAPPER, { id, arguments: args });
    const mcpOffered = (at: { offered(request: number): string[] }, request = 0) =>
      at.offered(request).filter((name) => name.startsWith("mcp__") || name.startsWith("tool_"));

    async function catalog(steps: ScriptedStep[], count = 21) {
      const at = await setup(steps, { tools: manyTools(count) });
      const server = await at.newServer();
      await at.grant(server.id);
      return { ...at, server };
    }

    test("21 tools: three wrappers are offered in their place, and built-in tools stay", async () => {
      const at = await catalog([answer]);
      await at.run();
      expect(mcpOffered(at)).toEqual([EXECUTE_WRAPPER, LOAD_WRAPPER, SEARCH_WRAPPER]);
      expect(at.offered(0)).toContain("get_current_time");
      const request = at.model.requests[0]!.body as { tools: Array<{ function: { name: string; description: string } }> };
      expect(request.tools.find((entry) => entry.function.name === SEARCH_WRAPPER)!.function.description).toContain("Empty query lists ids by source. Pass group to expand one source.");
    });

    test("20 connector tools stay direct alongside the built-in discovery tools", async () => {
      const at = await catalog([answer], 20);
      await at.run();
      expect(mcpOffered(at).filter((name) => name.startsWith("mcp__"))).toHaveLength(20);
      expect(mcpOffered(at)).toContain(SEARCH_WRAPPER);
    });

    test("a denied tool does not count towards the limit, and cannot be found once the catalog is on", async () => {
      const denied = "mcp__docs__tool_0";
      const under = await catalog([answer]);
      await insertPolicyRule(under.harness.db, { userId: under.userId, effect: "deny", match: { tools: [denied] }, label: "no tool 0" });
      await under.run();
      expect(mcpOffered(under).filter((name) => name.startsWith("mcp__"))).toHaveLength(20);
      expect(mcpOffered(under)).not.toContain(denied);

      const over = await catalog([call(SEARCH_WRAPPER, { query: "mcp__docs__tool_0" }), call(EXECUTE_WRAPPER, { id: denied, arguments: { q: "x" } }, "call_denied"), answer], 22);
      await insertPolicyRule(over.harness.db, { userId: over.userId, effect: "deny", match: { tools: [denied] }, label: "no tool 0" });
      const frames = await over.run();
      const results = frames.filter((frame) => frame.type === "TOOL_CALL_RESULT") as ResultFrame[];
      expect(JSON.parse(results[0]!.content)).toEqual({ tools: [] });
      expect(results[1]).toMatchObject({ metadata: { ownbot: { error: "unknown_tool" } } });
      expect(over.mcp.calls).toEqual([]);
    });

    test("search and load run without asking, read only the discovered list, and return the real schema", async () => {
      const at = await catalog([call(SEARCH_WRAPPER, { query: "tool_7" }, "call_search"), call(LOAD_WRAPPER, { id: REAL }, "call_load"), answer]);
      const frames = await at.run();

      const results = frames.filter((frame) => frame.type === "TOOL_CALL_RESULT") as ResultFrame[];
      expect(JSON.parse(results[0]!.content)).toMatchObject({ tools: [{ id: REAL, description: "Numbered tool 7", readOnly: false, inputSchema }] });
      expect(JSON.parse(results[1]!.content)).toMatchObject({ id: REAL, inputSchema: { required: ["q"] } });
      expect(frames.at(-1)).toMatchObject({ outcome: { type: "success" } });
      expect(at.mcp.calls).toEqual([]);
      expect(at.mcp.listCount()).toBe(1);
      expect((await auditOf(at.userId, at.threadId)).map((row) => row.action).sort()).toEqual([
        LOAD_WRAPPER,
        SEARCH_WRAPPER,
      ]);
      expect(await effectsOf(at.threadId)).toEqual([]);
    });

    test("a 70 kB schema is dropped at discovery: it cannot be found, loaded or run, and nothing comes back truncated", async () => {
      const big = "big_schema";
      const bigId = `mcp__docs__${big}`;
      const steps = [call(SEARCH_WRAPPER, { query: big }, "call_search"), call(LOAD_WRAPPER, { id: bigId }, "call_load"), execute({ q: "x" }, bigId), answer];
      const at = await setup(steps, {
        tools: [...manyTools(21), { name: big, description: "Big", inputSchema: { type: "object", description: "x".repeat(70_000) } }],
      });
      await at.grant((await at.newServer()).id);
      const logs = captureLogs();
      onTestFinished(logs.restore);

      const frames = await at.run();

      const results = frames.filter((frame) => frame.type === "TOOL_CALL_RESULT") as ResultFrame[];
      expect(JSON.parse(results[0]!.content)).toEqual({ tools: [] });
      expect(results.slice(1).map((result) => result.metadata?.ownbot?.error)).toEqual(["unknown_tool", "unknown_tool"]);
      expect(results.map((result) => result.metadata?.ownbot?.error)).not.toContain("truncated");
      expect(at.mcp.calls).toEqual([]);
      expect(logs.events.filter((entry) => entry.event === "mcp.tool_dropped")).toEqual([expect.objectContaining({ tool: big, reason: "invalid_schema" })]);
    });

    test("the largest schema allowed loads whole, even with the longest and costliest description", async () => {
      const name = "n".repeat(64 - "mcp__docs__".length);
      const id = `mcp__docs__${name}`;
      const empty = { type: "object" as const, description: "" };
      const inputSchema = { ...empty, description: "x".repeat(MCP_TOOL_SCHEMA_MAX_BYTES - JSON.stringify(empty).length) };
      // Each lone surrogate is 6 bytes in JSON: the most one unit of description can cost.
      const description = "\ud800".repeat(1024);
      const at = await setup([call(LOAD_WRAPPER, { id }), answer], { tools: [...manyTools(21), { name, description, inputSchema }] });
      await at.grant((await at.newServer()).id);

      const result = resultOf(await at.run());

      expect(result?.metadata?.ownbot?.error).toBeUndefined();
      expect(JSON.parse(result!.content)).toEqual({ id, description, inputSchema, readOnly: false });
    });

    test("execute is decided under the real name; the approval resumes the right tool with the right arguments", async () => {
      const at = await catalog([execute(), answer]);
      const asked = await at.run();
      const interrupt = interruptOf(asked);

      // The person is asked about the real tool, and nothing has reached the server.
      expect((interrupt as unknown as { message: string }).message).toContain(REAL);
      expect(at.mcp.calls).toEqual([]);
      expect(await effectsOf(at.threadId)).toEqual([expect.objectContaining({ tool: REAL, intent: "write", status: "intended" })]);

      const frames = await at.run({ resume: approve(interrupt) });

      expect(at.mcp.calls).toEqual([{ name: "tool_7", args: { q: "tiếng Việt" } }]);
      expect(resultOf(frames)?.metadata?.ownbot?.error).toBeUndefined();
      expect(await effectsOf(at.threadId)).toEqual([expect.objectContaining({ tool: REAL, intent: "write", status: "completed" })]);
      const audit = await auditOf(at.userId, at.threadId);
      const target = { server: "docs", serverId: at.server.id, serverRevision: "1" };
      expect(audit.map((row) => [row.action, row.eventType, row.decisionSource, row.target]).sort()).toEqual([
        [REAL, "action.approved", "approval", target],
        [REAL, "action.decided", "approval", target],
        [REAL, "action.decided", "ask_before_changes", target],
      ]);
      // The real tool is not offered after the resume either.
      expect(mcpOffered(at, 1)).toEqual([EXECUTE_WRAPPER, LOAD_WRAPPER, SEARCH_WRAPPER]);
    });

    test("arguments the real tool's schema refuses never reach the gateway or the server", async () => {
      const at = await catalog([execute({ wrong: 1 }), answer]);
      const frames = await at.run();
      expect(resultOf(frames)).toMatchObject({ metadata: { ownbot: { error: "invalid_arguments" } } });
      expect(at.mcp.calls).toEqual([]);
      expect(await effectsOf(at.threadId)).toEqual([]);
      expect(await auditOf(at.userId, at.threadId)).toEqual([]);
    });

    test("an id outside the discovered list is refused and audited, and runs nothing", async () => {
      const at = await catalog([execute({ q: "x" }, "mcp__docs__absent"), answer]);
      const frames = await at.run();
      expect(resultOf(frames)).toMatchObject({ metadata: { ownbot: { error: "unknown_tool" } } });
      expect(at.mcp.calls).toEqual([]);
      expect(await effectsOf(at.threadId)).toEqual([]);
      expect(await auditOf(at.userId, at.threadId)).toEqual([expect.objectContaining({ action: EXECUTE_WRAPPER, decisionSource: "unknown_tool", carriedOut: false })]);
    });

    test("a real tool named directly is not offered, so it is refused as unknown", async () => {
      const at = await catalog([call(REAL), answer]);
      await at.run();
      expect(at.mcp.calls).toEqual([]);
      expect((await auditOf(at.userId, at.threadId)).filter((row) => row.decisionSource === "unknown_tool")).toHaveLength(1);
    });

    test("a server revised between ask and approve refuses the catalog call like a direct one", async () => {
      const at = await catalog([execute(), answer]);
      const interrupt = interruptOf(await at.run());
      await at.api("PATCH", `/api/mcp-servers/${at.server.id}`, { name: "Mới" });

      const frames = await at.run({ resume: approve(interrupt) });

      expect(resultOf(frames)).toMatchObject({ metadata: { ownbot: { error: "refused" } } });
      expect(at.mcp.calls).toEqual([]);
      expect(await effectsOf(at.threadId)).toEqual([expect.objectContaining({ tool: REAL, status: "denied" })]);
    });

    test("a server deleted and created again under the same slug refuses the catalog call too", async () => {
      const at = await catalog([execute(), answer]);
      const interrupt = interruptOf(await at.run());
      await at.api("DELETE", `/api/mcp-servers/${at.server.id}`);
      await at.grant((await at.newServer()).id);

      const frames = await at.run({ resume: approve(interrupt) });

      expect(resultOf(frames)).toMatchObject({ metadata: { ownbot: { error: "refused" } } });
      expect(at.mcp.calls).toEqual([]);
      expect(await effectsOf(at.threadId)).toEqual([expect.objectContaining({ tool: REAL, status: "denied" })]);
    });

    test.each([
      ["rejected", { status: "resolved", payload: { approved: false } }, "action.rejected"],
      ["cancelled", { status: "cancelled" }, undefined],
    ])("%s: a fixed result, its effect denied under the real name, and nothing runs", async (error, answerEntry, auditRow) => {
      const at = await catalog([execute(), answer]);
      const interrupt = interruptOf(await at.run());

      const frames = await at.run({ resume: [{ interruptId: interrupt.id, ...answerEntry }] });

      expect(resultOf(frames)).toMatchObject({ metadata: { ownbot: { error } } });
      expect(at.mcp.calls).toEqual([]);
      expect(await effectsOf(at.threadId)).toEqual([expect.objectContaining({ tool: REAL, status: "denied" })]);
      const audit = await auditOf(at.userId, at.threadId);
      expect(audit.every((row) => row.action === REAL)).toBe(true);
      expect(audit.filter((row) => row.carriedOut)).toEqual([]);
      expect(audit.map((row) => row.eventType).sort()).toEqual(["action.decided", ...(auditRow ? [auditRow] : [])].sort());
    });

    describe("a stored call that no longer matches what was asked: 409 interrupt_invalid, nothing runs", () => {
      const tampered = async (edit: (stored: { id: string; arguments: Record<string, unknown> }) => unknown) => {
        const at = await catalog([execute(), answer]);
        const interrupt = interruptOf(await at.run());
        const rows = await observer.db.select().from(messages).where(eq(messages.threadId, at.threadId));
        const anchor = rows.find((row) => (row.content as { toolCalls?: unknown[] }).toolCalls !== undefined)!;
        const content = anchor.content as { toolCalls: Array<{ function: { arguments: string } }> };
        const fn = content.toolCalls[0]!.function;
        fn.arguments = JSON.stringify(edit(JSON.parse(fn.arguments)));
        await observer.db.update(messages).set({ content }).where(and(eq(messages.threadId, at.threadId), eq(messages.id, anchor.id)));

        const response = await postRun(at.harness.app, {
          userId: at.userId,
          body: runBody({ threadId: at.threadId, messages: [], resume: approve(interrupt) }),
        });

        expect(response.status).toBe(409);
        expect(await response.json()).toEqual({ error: "interrupt_invalid" });
        expect(at.mcp.calls).toEqual([]);
        expect(await effectsOf(at.threadId)).toEqual([expect.objectContaining({ tool: REAL, status: "intended" })]);
      };

      test("the wrapper's id names another tool than the effect", () => tampered((stored) => ({ ...stored, id: "mcp__docs__tool_8" })));
      test("the wrapper's arguments changed", () => tampered((stored) => ({ ...stored, arguments: { q: "khác" } })));
      test("the wrapper's arguments are not an object any more", () => tampered((stored) => ({ ...stored, arguments: ["q"] })));
    });

    test("arguments the tool refuses get a fixed hint to load its schema, with nothing of the remote's", async () => {
      const at = await catalog([execute({ wrong: 1 }), answer]);
      const result = resultOf(await at.run());
      expect(result?.content).toBe("invalid arguments: call tool_describe to see the schema");
    });

    test("load takes a unique short name and answers with the full id; execute takes only the full id", async () => {
      const at = await catalog([call(LOAD_WRAPPER, { id: "tool_7" }, "call_load"), execute({ q: "x" }, "tool_7"), answer]);
      const frames = await at.run();
      const results = frames.filter((frame) => frame.type === "TOOL_CALL_RESULT") as ResultFrame[];
      expect(JSON.parse(results[0]!.content)).toMatchObject({ id: REAL });
      expect(results[1]).toMatchObject({ metadata: { ownbot: { error: "unknown_tool" } } });
      expect(at.mcp.calls).toEqual([]);
    });

    test("a short name two servers share is not loaded", async () => {
      const at = await catalog([call(LOAD_WRAPPER, { id: "tool_7" }), answer]);
      const twin = await at.api("POST", "/api/mcp-servers", { slug: "twin", name: "x", transport: "streamable_http", endpoint: at.mcp.url });
      await at.grant(twin.body.server.id);
      expect(resultOf(await at.run())).toMatchObject({ metadata: { ownbot: { error: "unknown_tool" } } });
    });

    test("Always allow names the real tool, and then a catalog call runs without asking; a wrapper cannot be named", async () => {
      const at = await catalog([execute(), answer]);
      const rules = `/api/bots/${at.botId}/policy-rules`;
      for (const wrapper of [SEARCH_WRAPPER, LOAD_WRAPPER, EXECUTE_WRAPPER]) {
        expect(await at.api("POST", rules, { tool: wrapper })).toMatchObject({ status: 400, body: { error: "unknown_tool" } });
      }
      expect((await at.api("POST", rules, { tool: REAL })).status).toBe(201);

      const frames = await at.run();

      expect(frames.at(-1)).toMatchObject({ outcome: { type: "success" } });
      expect(at.mcp.calls).toEqual([{ name: "tool_7", args: { q: "tiếng Việt" } }]);
      expect(await effectsOf(at.threadId)).toEqual([expect.objectContaining({ tool: REAL, status: "completed" })]);
    });
  });
});

import type { BaseEvent } from "@ag-ui/core";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, onTestFinished, test, vi } from "vitest";
import { composioToolName } from "@ownbot/adapters";
import { type RunInput } from "@ownbot/runner/executor/agent-runtime.ts";
import { captureLogs } from "@ownbot/runner/logging/memory-sink.ts";
import { framesOf } from "@ownbot/runner/executor/internal-runtime.ts";
import { parseRemoteAgentSettings } from "@ownbot/runner/env.ts";
import {
  type DatabaseHandle,
  auditEvents,
  connectionConnectStates,
  connections,
  createDb,
  deleteUsersByIds,
  externalEffects,
  insertPolicyRule,
  listAuditEvents,
  loadPolicy,
  messages,
} from "@ownbot/db";
import { type ComposioEmulator, type ComposioEmulatorTool, startComposioEmulator } from "./composio-emulator.ts";
import { askBeforeChanges, createAgentHarness, seededBotId, postRun, readSseEvents, runBody, scriptedRuntime, seedActor, asUser } from "./harness.ts";
import { type ScriptedStep, scriptTurns } from "../fixtures/scripted-turns.ts";

/**
 * Composio end to end: routes, the connect flow, per-run discovery, the grant checked
 * again for each call, human approval. Through the HTTP routes, the real executor, the database gateway,
 * the model emulator and the real SDK against the emulator on loopback; no other network.
 */

const DISCOVERY_TOOLS = ["tool_call", "tool_describe", "tool_search"];
const enabled = process.env.VERIFY_DATABASE === "1";

const API_KEY = "ak_postgres_sentinel_key";
const PUBLIC_ORIGIN = "https://ownbot.example";
const COOKIE = "__Secure-ownbot_connect_state";
const SEND = "composio__gmail__GMAIL_SEND";
const READ = "composio__gmail__GMAIL_READ";
const TOOLS: ComposioEmulatorTool[] = [
  { slug: "GMAIL_SEND", toolkit: "gmail", description: "Sends mail", tags: ["createHint"] },
  { slug: "GMAIL_READ", toolkit: "gmail", description: "Reads mail", tags: ["readOnlyHint"] },
  { slug: "GMAIL_ODD", toolkit: "gmail", description: "Says both", tags: ["readOnlyHint", "destructiveHint"] },
  { slug: "COMPOSIO_MULTI_EXECUTE_TOOL", toolkit: "composio", description: "Runs anything" },
  { slug: "COMPOSIO_SEARCH_TOOLS", toolkit: "gmail", description: "Finds anything" },
  { slug: "GITHUB_DELETE_REPO", toolkit: "other", description: "Listed under the wrong toolkit" },
];

type Interrupt = { id: string; toolCallId: string };
type Finished = BaseEvent & { outcome?: { type: string; interrupts?: Interrupt[] } };
type ResultFrame = BaseEvent & { content: string; metadata?: { ownbot?: { error?: string } } };

const call = (name: string, args: unknown = { q: "tiếng Việt" }, id = "call_composio"): ScriptedStep => ({
  response: { kind: "tool-calls", text: [], calls: [{ id, name, arguments: JSON.stringify(args) }] },
});
const answer: ScriptedStep = { response: { kind: "stream", chunks: ["Xong."] } };

describe.skipIf(!enabled)("Composio", () => {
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
    options: { tools?: ComposioEmulatorTool[]; onExecute?: (execution: { connectedAccountId: unknown }) => unknown; toolkits?: string[]; reconcile?: boolean } = {},
  ) {
    const model = scriptTurns(steps);
    closers.push(() => model.stop());
    const composio: ComposioEmulator = await startComposioEmulator({
      tools: options.tools ?? TOOLS,
      ...(options.onExecute ? { onExecute: options.onExecute } : {}),
    });
    closers.push(() => composio.close());
    const common = { apiKey: API_KEY, baseUrl: composio.url, toolkits: new Set(options.toolkits ?? ["gmail", "github"]) };
    // Verifier unless asked: the tests below the reconcile block connect through the verifier flow.
    const composioSettings = options.reconcile
      ? { ...common, connectMode: "reconcile" as const }
      : { ...common, connectMode: "verifier" as const, publicOrigin: PUBLIC_ORIGIN };
    const harness = createAgentHarness({
      runtime: framesOf(model.runtime({ model: "emulator", timeoutMs: 5000 })),
      composio: composioSettings,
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
    const raw = (method: string, path: string, init: { body?: unknown; as?: string; cookie?: string } = {}) =>
      harness.app.request(`${PUBLIC_ORIGIN}${path}`, {
        method,
        headers: {
          "content-type": "application/json",
          ...asUser(init.as ?? userId),
          // A browser sends the flow's cookie next to the session cookie.
          ...(init.cookie ? { cookie: `${asUser(init.as ?? userId).cookie}; ${init.cookie}` } : {}),
        },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      });
    const api = async (method: string, path: string, body?: unknown, as: string = userId) => {
      const response = await raw(method, path, { body, as });
      const text = await response.text();
      return { status: response.status, text, body: (text ? JSON.parse(text) : null) as Record<string, any> };
    };
    /** Begin and the start route: the state, as the browser's cookie would hold it. */
    const openFlow = async (toolkit = "gmail", as: string = userId) => {
      const begun = await api("POST", "/api/connections/connect", { connectorId: "composio", app: toolkit }, as);
      expect(begun.status).toBe(201);
      const state = new URL(begun.body.url as string).pathname.split("/").at(-1)!;
      const started = await raw("GET", `/api/connections/composio/connect/${state}`, { as });
      expect(started.status).toBe(302);
      return { state, url: begun.body.url as string, started };
    };
    const callback = (state: string | null, sessionUri: string | null, as: string = userId) =>
      raw("GET", `/api/connections/composio/callback${sessionUri === null ? "" : `?session_uri=${encodeURIComponent(sessionUri)}`}`, {
        as,
        ...(state === null ? {} : { cookie: `${COOKIE}=${state}` }),
      });
    /** Where the callback sends the browser: the web page that closes the tab or says it failed. */
    const landed = (response: Response, status: "connected" | "failed") => {
      expect(response.status).toBe(302);
      expect(response.headers.get("location")).toBe(`/integrations/callback?status=${status}`);
    };
    /** The person's stored connection to a toolkit, as the connections list shows it. */
    const stored = async (toolkit: string, as: string = userId) => {
      const [row] = await observer.db.select().from(connections).where(and(eq(connections.userId, as), eq(connections.app, toolkit)));
      return { id: row!.id, revision: row!.revision, status: row!.status, app: row!.app };
    };
    /** The whole flow; the connection and the account Composio made for it. */
    const connect = async (toolkit = "gmail", as: string = userId) => {
      const { state } = await openFlow(toolkit, as);
      const { sessionUri, accountId } = composio.verifierSession({ userId: as, toolkit });
      landed(await callback(state, sessionUri, as), "connected");
      return { connection: await stored(toolkit, as), accountId };
    };
    const botId = await seededBotId(harness.app, userId);
    const grant = (connectionId: string, bot: string = botId, body: unknown = { allowAllTools: true, allowedTools: [] }, as: string = userId) =>
      api("PUT", `/api/bots/${bot}/connection-grants/${connectionId}`, body, as);
    const threadId = crypto.randomUUID();
    const run = async (input: { resume?: unknown[] } = {}) => {
      const response = await postRun(harness.app, {
        userId,
        body: runBody({
          threadId,
          messages: input.resume ? [] : [{ id: crypto.randomUUID(), role: "user", content: "Gửi thư giúp tôi" }],
          ...(input.resume ? { resume: input.resume } : {}),
        }),
      });
      expect(response.status).toBe(200);
      return readSseEvents(response);
    };
    const offered = (request: number) =>
      ((model.requests[request]?.body as { tools?: Array<{ function: { name: string } }> }).tools ?? []).map((tool) => tool.function.name).filter((name) => name.startsWith("composio__") || name.startsWith("tool_")).sort();
    return { model, composio, composioSettings, harness, userId, newUser, raw, api, openFlow, callback, landed, stored, connect, botId, grant, threadId, run, offered };
  }

  test("lists only the actor's connected toolkit tools and pending flows", async () => {
    const at = await setup();
    const other = await at.newUser();
    await at.openFlow("github");
    const pending = await at.api("GET", "/api/connections");
    expect(pending.body.connectors[0].pending).toEqual(["github"]);
    expect((await at.api("GET", "/api/connections", undefined, other)).body.connectors[0].pending).toEqual([]);
    const { connection } = await at.connect();
    const path = `/api/connections/${connection.id}/tools`;
    const result = await at.api("GET", path);
    expect(result.status).toBe(200);
    expect(result.body.tools).toEqual(expect.arrayContaining([
      { name: READ, slug: "GMAIL_READ", readOnly: true },
      { name: SEND, slug: "GMAIL_SEND", readOnly: false },
    ]));
    expect(result.body.tools).toHaveLength(3);
    expect((await at.api("GET", path, undefined, other)).status).toBe(404);
    expect((await at.api("GET", "/api/connections/no/tools")).status).toBe(404);
    await at.api("DELETE", `/api/connections/${connection.id}`);
    expect((await at.api("GET", path)).status).toBe(404);
  });

  const interruptOf = (frames: BaseEvent[]): Interrupt => {
    const finished = frames.at(-1) as Finished;
    expect(finished.outcome?.type).toBe("interrupt");
    return finished.outcome!.interrupts![0]!;
  };
  const approve = (interrupt: Interrupt) => [{ interruptId: interrupt.id, status: "resolved", payload: { approved: true } }];
  const resultOf = (frames: BaseEvent[]) => frames.find((frame) => frame.type === "TOOL_CALL_RESULT") as ResultFrame | undefined;
  const effectsOf = (threadId: string) => observer.db.select().from(externalEffects).where(eq(externalEffects.threadId, threadId));
  const auditOf = (userId: string, threadId: string) => listAuditEvents(observer.db, { userId, limit: 50 }).then((rows) => rows.filter((row) => row.threadId === threadId));
  const clearedCookie = (response: Response) => {
    const cookie = response.headers.get("set-cookie") ?? "";
    expect(cookie).toContain(`${COOKIE}=;`);
    expect(cookie).toContain("Max-Age=0");
    expect(cookie).toContain("Path=/api/connections/composio/callback");
  };
  const FORGED = "A".repeat(43);

  describe("upstream failures are logged, the answer stays fixed", () => {
    const failures = (logs: ReturnType<typeof captureLogs>) => logs.events.filter((entry) => entry.event === "composio.request_failed");
    /** What a Composio error might repeat back: the key, a URL, a full account id. */
    const leaky = (at: Awaited<ReturnType<typeof setup>>) => ({
      message: `Invalid auth config for key ${API_KEY} at ${at.composio.url}/api/v3/link?token=abc on ca_verylongaccountid123 ${"x".repeat(400)}`,
      code: "AUTH_CONFIG_INVALID",
      slug: "auth_config_invalid",
    });
    const noSecrets = (at: Awaited<ReturnType<typeof setup>>, logged: unknown) => {
      const text = JSON.stringify(logged);
      expect(text).not.toContain(API_KEY);
      expect(text).not.toContain(at.composio.origin);
      expect(text).not.toContain("://");
      expect(text).not.toContain("ca_verylongaccountid123");
      expect(text).not.toContain("tiếng Việt");
    };

    test("an error that echoes arguments and tokens logs none of its text: only status, code, slug and names", async () => {
      const at = await setup([call(SEND, { q: "argument-sentinel-tiếng-Việt" }), answer]);
      const logs = captureLogs();
      onTestFinished(logs.restore);
      const { connection } = await at.connect();
      await at.grant(connection.id);
      expect((await at.api("POST", `/api/bots/${at.botId}/policy-rules`, { tool: SEND })).status).toBe(201);
      at.composio.failPath(/tools\/execute/, 400, {
        message: "Bad request for {q: argument-sentinel-tiếng-Việt} with gho_usertoken1234567890 and Bearer sk-live-secret",
        code: "VALIDATION ERROR with spaces",
        slug: "ActionExecute_InvalidArguments",
      });

      await at.run();

      const logged = failures(logs);
      expect(logged).toEqual([expect.objectContaining({ operation: "execute", toolkit: "gmail", status: 400, slug: "ActionExecute_InvalidArguments" })]);
      expect(logged[0]).not.toHaveProperty("message");
      // Not an identifier: left out rather than logged as text.
      expect(logged[0]).not.toHaveProperty("code");
      const text = JSON.stringify(logs.events);
      for (const leaked of ["argument-sentinel", "gho_usertoken", "sk-live-secret", "Bad request for"]) expect(text).not.toContain(leaked);
    });

    test("an API key error keeps its message, cut and scrubbed: it names the route or permission", async () => {
      const at = await setup([], { reconcile: true });
      const logs = captureLogs();
      onTestFinished(logs.restore);
      at.composio.failPath(/\/link$/, 403, {
        message: `API key ${API_KEY} lacks permission for route POST /api/v3/tool_router/session/link`,
        code: "403",
        slug: "APIKey_RouteNotAllowed",
      });

      await at.api("POST", "/api/connections/connect", { connectorId: "composio", app: "gmail" });

      const [entry] = failures(logs) as Array<{ message?: string; slug?: string }>;
      expect(entry).toMatchObject({ slug: "APIKey_RouteNotAllowed", status: 403 });
      expect(entry?.message).toContain("lacks permission for route POST /api/v3/tool_router/session/link");
      expect(entry?.message).not.toContain(API_KEY);
    });

    test("a failing Connect logs one line with status, code and slug; the answer is the fixed code", async () => {
      const at = await setup([], { reconcile: true });
      const logs = captureLogs();
      onTestFinished(logs.restore);
      at.composio.failPath(/\/link$/, 400, leaky(at));

      const begun = await at.api("POST", "/api/connections/connect", { connectorId: "composio", app: "gmail" });

      expect(begun).toMatchObject({ status: 503, body: { error: "connector_unavailable" } });
      expect(begun.text).toBe('{"error":"connector_unavailable"}');
      const logged = failures(logs);
      expect(logged).toEqual([
        expect.objectContaining({ operation: "begin", toolkit: "gmail", failure: "unavailable", status: 400, code: "AUTH_CONFIG_INVALID", slug: "auth_config_invalid" }),
      ]);
      const entry = logged[0] as { message?: string; errorName?: string };
      expect(entry.errorName).toEqual(expect.any(String));
      expect(entry).not.toHaveProperty("message");
      noSecrets(at, logs.events);
    });

    test("check, tools, execute and revoke each log their own operation, once", async () => {
      const at = await setup([call(SEND), answer]);
      const logs = captureLogs();
      onTestFinished(logs.restore);
      const { connection } = await at.connect();
      await at.grant(connection.id);
      expect((await at.api("POST", `/api/bots/${at.botId}/policy-rules`, { tool: SEND })).status).toBe(201);

      at.composio.failPath(/\/tools$/, 503, leaky(at));
      expect((await at.api("GET", `/api/connections/${connection.id}/tools`)).body).toEqual({ error: "connector_unavailable" });
      at.composio.failPath(/tools\/execute/, 500, leaky(at));
      await at.run();
      at.composio.failPath(/connected_accounts\/ca_/, 502, leaky(at));
      expect((await at.api("DELETE", `/api/connections/${connection.id}`)).status).toBe(503);

      expect(failures(logs).map((entry) => [(entry as { operation: string }).operation, (entry as { status?: number }).status])).toEqual([
        ["tools", 503],
        ["execute", 500],
        ["revoke", 502],
      ]);
      noSecrets(at, logs.events);
    });

    test("a reconcile check that cannot reach Composio logs it as check", async () => {
      const at = await setup([], { reconcile: true });
      await at.api("POST", "/api/connections/connect", { connectorId: "composio", app: "gmail" });
      const logs = captureLogs();
      onTestFinished(logs.restore);
      at.composio.failPath(/connected_accounts/, 429, { code: "RATE_LIMITED" });

      expect((await at.api("POST", "/api/connections/connect/check", { connectorId: "composio", app: "gmail" })).body).toEqual({ error: "connector_unavailable" });
      expect(failures(logs)).toEqual([expect.objectContaining({ operation: "check", toolkit: "gmail", status: 429, code: "RATE_LIMITED" })]);
    });
  });

  describe("reconcile connect (the default mode)", () => {
    /** The open flow's start, from the database: the time an account must be newer than. */
    const flowStart = async (userId: string, toolkit = "gmail") => {
      const rows = await observer.db.select().from(connectionConnectStates).where(eq(connectionConnectStates.userId, userId));
      const open = rows.filter((row) => row.app === toolkit && row.stateHash === null && row.usedAt === null);
      expect(open).toHaveLength(1);
      return open[0]!.createdAt;
    };
    const after = (start: Date, ms = 1000) => new Date(start.getTime() + ms);
    const begin = async (at: Awaited<ReturnType<typeof setup>>, toolkit = "gmail", as = at.userId) => {
      const begun = await at.api("POST", "/api/connections/connect", { connectorId: "composio", app: toolkit }, as);
      expect(begun.status).toBe(201);
      return { body: begun.body, start: await flowStart(as, toolkit) };
    };
    const check = (at: Awaited<ReturnType<typeof setup>>, toolkit = "gmail", as = at.userId) => at.api("POST", "/api/connections/connect/check", { connectorId: "composio", app: toolkit }, as);
    const stored = (userId: string) => observer.db.select().from(connections).where(eq(connections.userId, userId));

    test("begin returns Composio's own link: no start route, no cookie, no callback, no public origin", async () => {
      const at = await setup([], { reconcile: true });
      const begun = await at.raw("POST", "/api/connections/connect", { body: { connectorId: "composio", app: "gmail" } });
      expect(begun.status).toBe(201);
      expect(begun.headers.get("set-cookie")).toBeNull();
      const body = (await begun.json()) as { url: string; expiresAt: string; mode: string };
      expect(body.mode).toBe("reconcile");
      expect(new URL(body.url).origin).toBe("https://connect.composio.example");
      expect(Date.parse(body.expiresAt) - Date.now()).toBeLessThanOrEqual(10 * 60 * 1000);
      expect(at.composio.linkRequests).toHaveLength(1);
      expect(at.composio.linkRequests[0]).not.toHaveProperty("callback_url");
      expect(JSON.stringify(at.composio.linkRequests[0])).not.toContain(PUBLIC_ORIGIN);
      const [row] = await observer.db.select().from(connectionConnectStates).where(eq(connectionConnectStates.userId, at.userId));
      expect(row).toMatchObject({ stateHash: null, redirectUrl: null, app: "gmail", usedAt: null });
      expect((await at.api("GET", "/api/connections")).body).toMatchObject({ connectors: [{ id: "composio", pending: ["gmail"], connectMode: "reconcile" }] });
      expect((await at.raw("GET", "/api/connections/composio/connect/anything")).status).toBe(404);
      at.landed(await at.raw("GET", "/api/connections/composio/callback?session_uri=x"), "failed");
    });

    test("the one account made after begin is linked, once; the flow is then used up", async () => {
      const at = await setup([], { reconcile: true });
      const { start } = await begin(at);
      expect((await check(at)).body).toEqual({ status: "not_yet" });
      const accountId = at.composio.finishConnect({ userId: at.userId, toolkit: "gmail", createdAt: after(start) });

      const checked = await check(at);

      expect(checked.body).toMatchObject({ status: "connected", connection: { app: "gmail", status: "active", revision: 1 } });
      expect(checked.text).not.toContain(accountId);
      expect(await stored(at.userId)).toEqual([expect.objectContaining({ app: "gmail", externalAccountId: accountId, status: "active" })]);
      expect((await at.api("GET", "/api/connections")).body.connectors[0].pending).toEqual([]);
      expect((await check(at)).body).toEqual({ status: "no_pending" });
      const audit = await observer.db.select().from(auditEvents).where(eq(auditEvents.userId, at.userId));
      expect(audit.filter((row) => row.action === "composio.connect")).toHaveLength(1);
      expect(((await loadPolicy(observer.db, { userId: at.userId, botId: at.botId })).personalRules).some((rule) => JSON.stringify(rule.match) === '{"composioToolkits":["gmail"]}')).toBe(false);
    });

    test("accounts made before begin, another user's and another toolkit's are never linked", async () => {
      const at = await setup([], { reconcile: true });
      const other = await at.newUser();
      at.composio.finishConnect({ userId: at.userId, toolkit: "gmail", createdAt: new Date(Date.now() - 60 * 60 * 1000) });
      const { start } = await begin(at);
      at.composio.finishConnect({ userId: at.userId, toolkit: "gmail", createdAt: new Date(start.getTime() - 1000) });
      at.composio.finishConnect({ userId: other, toolkit: "gmail", createdAt: after(start) });
      at.composio.finishConnect({ userId: at.userId, toolkit: "github", createdAt: after(start) });
      at.composio.finishConnect({ userId: at.userId, toolkit: "gmail", createdAt: after(start), status: "INITIATED" });

      expect((await check(at)).body).toEqual({ status: "not_yet" });
      expect(await stored(at.userId)).toEqual([]);
      expect(await stored(other)).toEqual([]);
      // The other user has no flow of their own, and cannot use this one.
      expect((await check(at, "gmail", other)).body).toEqual({ status: "no_pending" });
    });

    test("two new accounts are ambiguous: nothing is linked and the flow stays; Connect again opens a new window", async () => {
      const at = await setup([], { reconcile: true });
      await begin(at);
      // The flow began a minute ago, and both accounts were made since: both are in the past by the next begin.
      const start = new Date(Date.now() - 60_000);
      await observer.db.update(connectionConnectStates).set({ createdAt: start }).where(eq(connectionConnectStates.userId, at.userId));
      at.composio.finishConnect({ userId: at.userId, toolkit: "gmail", createdAt: after(start, 1000) });
      at.composio.finishConnect({ userId: at.userId, toolkit: "gmail", createdAt: after(start, 2000) });

      expect((await check(at)).body).toEqual({ status: "ambiguous" });
      expect((await check(at)).body).toEqual({ status: "ambiguous" });
      expect(await stored(at.userId)).toEqual([]);
      expect(at.composio.deleted).toEqual([]);

      // A new begin replaces the open flow: only accounts newer than it count.
      const again = await begin(at);
      const chosen = at.composio.finishConnect({ userId: at.userId, toolkit: "gmail", createdAt: after(again.start, 60 * 60 * 1000) });
      expect((await check(at)).body).toMatchObject({ status: "connected" });
      expect(await stored(at.userId)).toEqual([expect.objectContaining({ externalAccountId: chosen })]);
    });

    test("an expired flow links nothing, even with one new account", async () => {
      const at = await setup([], { reconcile: true });
      const { start } = await begin(at);
      at.composio.finishConnect({ userId: at.userId, toolkit: "gmail", createdAt: after(start) });
      await observer.db.update(connectionConnectStates).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(connectionConnectStates.userId, at.userId));

      expect((await check(at)).body).toEqual({ status: "no_pending" });
      expect(await stored(at.userId)).toEqual([]);
      expect((await at.api("GET", "/api/connections")).body.connectors[0].pending).toEqual([]);
    });

    test("an account OwnBot already holds is never new, whatever its date says", async () => {
      const at = await setup([], { reconcile: true });
      const first = await begin(at);
      const held = at.composio.finishConnect({ userId: at.userId, toolkit: "gmail", createdAt: after(first.start, 24 * 60 * 60 * 1000) });
      expect((await check(at)).body).toMatchObject({ status: "connected" });

      await begin(at);

      expect((await check(at)).body).toEqual({ status: "not_yet" });
      expect(await stored(at.userId)).toEqual([expect.objectContaining({ externalAccountId: held, revision: 1 })]);
    });

    test("connecting a new account replaces the old one: a revision, and the old account deleted upstream", async () => {
      const at = await setup([], { reconcile: true });
      const first = await begin(at);
      const old = at.composio.finishConnect({ userId: at.userId, toolkit: "gmail", createdAt: after(first.start) });
      expect((await check(at)).body).toMatchObject({ status: "connected" });
      const second = await begin(at);
      const fresh = at.composio.finishConnect({ userId: at.userId, toolkit: "gmail", createdAt: after(second.start, 60 * 60 * 1000) });

      expect((await check(at)).body).toMatchObject({ status: "connected", connection: { revision: 2 } });
      expect(await stored(at.userId)).toEqual([expect.objectContaining({ externalAccountId: fresh, revision: 2 })]);
      expect(at.composio.deleted).toEqual([old]);
    });

    test("concurrent begins leave exactly one open flow, and the replaced window links nothing", async () => {
      const at = await setup([], { reconcile: true });
      const begun = await Promise.all(Array.from({ length: 5 }, () => at.api("POST", "/api/connections/connect", { connectorId: "composio", app: "gmail" })));
      expect(begun.map((response) => response.status)).toEqual([201, 201, 201, 201, 201]);
      const open = (await observer.db.select().from(connectionConnectStates).where(eq(connectionConnectStates.userId, at.userId))).filter(
        (row) => row.stateHash === null && row.usedAt === null,
      );
      expect(open).toHaveLength(1);

      // An account made in the window the last begin replaced is older than the open flow: never linked.
      const replaced = new Date(open[0]!.createdAt.getTime() - 1);
      at.composio.finishConnect({ userId: at.userId, toolkit: "gmail", createdAt: replaced });
      expect((await check(at)).body).toEqual({ status: "not_yet" });
      expect(await stored(at.userId)).toEqual([]);
    });

    test("a check that read a flow a later begin replaced cannot claim it", async () => {
      const at = await setup([], { reconcile: true });
      const first = await begin(at);
      const [before] = await observer.db.select().from(connectionConnectStates).where(eq(connectionConnectStates.userId, at.userId));
      await begin(at);
      const [after] = await observer.db.select().from(connectionConnectStates).where(eq(connectionConnectStates.userId, at.userId));
      expect(after!.id).not.toBe(before!.id);
      expect(after!.createdAt.getTime()).toBeGreaterThanOrEqual(first.start.getTime());
      // The database's rule, not only the begin's: a second open flow for the toolkit is refused.
      const second = observer.db.insert(connectionConnectStates).values({ userId: at.userId, connectorId: "composio", app: "gmail", expiresAt: new Date(Date.now() + 60_000) });
      await expect(second).rejects.toMatchObject({ cause: { constraint_name: "connection_connect_states_open_pending_unique" } });
    });

    test("of concurrent checks, one links", async () => {
      const at = await setup([], { reconcile: true });
      const { start } = await begin(at);
      at.composio.finishConnect({ userId: at.userId, toolkit: "gmail", createdAt: after(start) });

      const answers = (await Promise.all([check(at), check(at), check(at)])).map((response) => response.body.status).sort();

      expect(answers).toEqual(["connected", "no_pending", "no_pending"]);
      expect(await stored(at.userId)).toHaveLength(1);
    });

    test("Composio failing leaves the flow open; a failed begin leaves no flow", async () => {
      const at = await setup([], { reconcile: true });
      await begin(at);
      at.composio.failPath(/connected_accounts/, 500);
      expect(await check(at)).toMatchObject({ status: 503, body: { error: "connector_unavailable" } });
      at.composio.failPath(null);
      expect((await check(at)).body).toEqual({ status: "not_yet" });

      at.composio.failPath(/link$/, 500);
      expect((await at.api("POST", "/api/connections/connect", { connectorId: "composio", app: "github" })).status).toBe(503);
      expect((await at.api("GET", "/api/connections")).body.connectors[0].pending).toEqual(["gmail"]);
    });

    test("only allowlisted toolkits, nothing but a toolkit in the body, and check answers only in reconcile mode", async () => {
      const at = await setup([], { reconcile: true, toolkits: ["gmail"] });
      expect(await at.api("POST", "/api/connections/connect/check", { connectorId: "composio", app: "github" })).toMatchObject({ status: 400, body: { error: "app_not_allowed" } });
      expect((await at.api("POST", "/api/connections/connect/check", { toolkit: "gmail", userId: crypto.randomUUID() })).status).toBe(400);
      const verifier = await setup();
      expect(await verifier.api("POST", "/api/connections/connect/check", { connectorId: "composio", app: "gmail" })).toMatchObject({ status: 404, body: { error: "not_found" } });
    });
  });

  describe("connect flow", () => {
    test("begin stores a hashed state for at most 10 minutes and returns a link on the public origin, not Composio's", async () => {
      const at = await setup();
      const begun = await at.api("POST", "/api/connections/connect", { connectorId: "composio", app: "gmail" });
      expect(begun.status).toBe(201);
      const url = new URL(begun.body.url as string);
      expect(url.origin).toBe(PUBLIC_ORIGIN);
      const state = url.pathname.split("/").at(-1)!;
      expect(Buffer.from(state, "base64url")).toHaveLength(32);
      const [row] = await observer.db.select().from(connectionConnectStates).where(eq(connectionConnectStates.userId, at.userId));
      expect(JSON.stringify(row)).not.toContain(state);
      expect(row).toMatchObject({ connectorId: "composio", app: "gmail", usedAt: null });
      expect(row!.expiresAt.getTime() - row!.createdAt.getTime()).toBeLessThanOrEqual(10 * 60 * 1000 + 1000);
      expect(at.composio.requests.find((request) => request.path.endsWith("/tool_router/session"))?.body?.user_id).toBe(at.userId);
    });

    test("the start route sets the cookie, limited to the callback, and goes on to Composio's link", async () => {
      const at = await setup();
      const { state, started } = await at.openFlow();
      expect(started.headers.get("location")).toMatch(/^https:\/\/connect\.composio\.example\/link\//);
      expect(started.headers.get("cache-control")).toBe("no-store");
      const cookie = started.headers.get("set-cookie") ?? "";
      expect(cookie).toContain(`${COOKIE}=${state}`);
      expect(cookie).toContain("HttpOnly");
      expect(cookie).toContain("Secure");
      expect(cookie).toContain("SameSite=Lax");
      expect(cookie).toContain("Path=/api/connections/composio/callback");
      const maxAge = Number(/Max-Age=(\d+)/.exec(cookie)?.[1]);
      expect(maxAge).toBeGreaterThan(0);
      expect(maxAge).toBeLessThanOrEqual(600);
    });

    test("the start route does not redirect for a state that is unknown, malformed, expired, used or another user's", async () => {
      const at = await setup();
      const refused = async (state: string, as: string = at.userId) => {
        const response = await at.raw("GET", `/api/connections/composio/connect/${state}`, { as });
        expect(response.status).toBe(404);
        expect(await response.json()).toEqual({ error: "not_found" });
        expect(response.headers.get("location")).toBeNull();
        expect(response.headers.get("set-cookie")).toBeNull();
      };
      await refused(FORGED);
      await refused("not-a-state");

      const stranger = await at.newUser();
      const other = await at.openFlow();
      await refused(other.state, stranger);

      const expired = await at.openFlow();
      await observer.db.update(connectionConnectStates).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(connectionConnectStates.userId, at.userId));
      await refused(expired.state);

      const used = await at.openFlow();
      const { sessionUri } = at.composio.verifierSession({ userId: at.userId, toolkit: "gmail" });
      at.landed(await at.callback(used.state, sessionUri), "connected");
      await refused(used.state);
    });

    test("the callback redeems the session for the authenticated user, stores the connection and clears the cookie", async () => {
      const at = await setup();
      const { state } = await at.openFlow();
      const { sessionUri, accountId } = at.composio.verifierSession({ userId: at.userId, toolkit: "gmail" });
      const response = await at.callback(state, sessionUri);
      at.landed(response, "connected");
      clearedCookie(response);
      expect(await response.text()).not.toContain(accountId);
      expect(await at.stored("gmail")).toMatchObject({ app: "gmail", status: "active", revision: 1 });
      expect(at.composio.requests.find((request) => request.path.endsWith("/complete_auth"))?.body).toEqual({ user_id: at.userId, session_uri: sessionUri });

      const [row] = await observer.db.select().from(connections).where(eq(connections.userId, at.userId));
      expect(row).toMatchObject({ connectorId: "composio", app: "gmail", externalAccountId: accountId, status: "active", revision: 1 });
      const listed = await at.api("GET", "/api/connections");
      expect(listed.body.connectors[0].apps).toEqual(["github", "gmail"]);
      expect(listed.text).not.toContain(accountId);

      const policy = await loadPolicy(observer.db, { userId: at.userId, botId: at.botId });
      // GOV1: connecting adds no rule; the app's tools run as the person's Approvals decide.
      expect(policy.personalRules.filter((rule) => JSON.stringify(rule.match).includes("gmail"))).toEqual([]);
      const audit = await observer.db.select().from(auditEvents).where(eq(auditEvents.eventType, "composio.connection_changed"));
      const mine = audit.filter((row) => row.userId === at.userId);
      expect(mine).toHaveLength(1);
      expect(JSON.stringify(mine[0])).not.toContain(accountId);
    });

    test("a state is single use: a replay does not reach Composio", async () => {
      const at = await setup();
      const { state } = await at.openFlow();
      const first = at.composio.verifierSession({ userId: at.userId, toolkit: "gmail" });
      at.landed(await at.callback(state, first.sessionUri), "connected");
      const second = at.composio.verifierSession({ userId: at.userId, toolkit: "gmail" });
      const replay = await at.callback(state, second.sessionUri);
      at.landed(replay, "failed");
      clearedCookie(replay);
      expect(at.composio.redeemed).toEqual([first.sessionUri]);
    });

    test("of concurrent callbacks with one state, one redeems", async () => {
      const at = await setup();
      const { state } = await at.openFlow();
      const sessions = [0, 1, 2, 3].map(() => at.composio.verifierSession({ userId: at.userId, toolkit: "gmail" }));
      const answers = await Promise.all(sessions.map(({ sessionUri }) => at.callback(state, sessionUri)));
      expect(answers.map((answered) => answered.headers.get("location")).sort()).toEqual(["/integrations/callback?status=connected", ...Array<string>(3).fill("/integrations/callback?status=failed")]);
      expect(at.composio.redeemed).toHaveLength(1);
    });

    test.each([
      ["no cookie", null],
      ["a forged state", FORGED],
      ["a malformed state", "not-a-state"],
    ])("%s is refused before Composio, and the cookie is cleared", async (_name, state) => {
      const at = await setup();
      await at.openFlow();
      const { sessionUri } = at.composio.verifierSession({ userId: at.userId, toolkit: "gmail" });
      const response = await at.callback(state, sessionUri);
      at.landed(response, "failed");
      clearedCookie(response);
      expect(at.composio.redeemed).toEqual([]);
    });

    test("an expired state is refused before Composio", async () => {
      const at = await setup();
      const { state } = await at.openFlow();
      await observer.db.update(connectionConnectStates).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(connectionConnectStates.userId, at.userId));
      const { sessionUri } = at.composio.verifierSession({ userId: at.userId, toolkit: "gmail" });
      const response = await at.callback(state, sessionUri);
      at.landed(response, "failed");
      clearedCookie(response);
      expect(at.composio.redeemed).toEqual([]);
    });

    test("another user's state is refused and stays usable by its owner", async () => {
      const at = await setup();
      const stranger = await at.newUser();
      const { state } = await at.openFlow();
      const { sessionUri } = at.composio.verifierSession({ userId: at.userId, toolkit: "gmail" });
      at.landed(await at.callback(state, sessionUri, stranger), "failed");
      expect(at.composio.redeemed).toEqual([]);
      at.landed(await at.callback(state, sessionUri), "connected");
    });

    test("a callback with no session URI does not use the state up", async () => {
      const at = await setup();
      const { state } = await at.openFlow();
      at.landed(await at.callback(state, null), "failed");
      const { sessionUri } = at.composio.verifierSession({ userId: at.userId, toolkit: "gmail" });
      at.landed(await at.callback(state, sessionUri), "connected");
    });

    test("a session URI Composio refuses stores nothing", async () => {
      const at = await setup();
      const { state } = await at.openFlow();
      const response = await at.callback(state, "https://backend.composio.example/session/unknown");
      at.landed(response, "failed");
      clearedCookie(response);
      expect(await observer.db.select().from(connections).where(eq(connections.userId, at.userId))).toEqual([]);
    });

    test("an account of another toolkit than the flow's is deleted upstream and not stored", async () => {
      const at = await setup();
      const { state } = await at.openFlow("gmail");
      const { sessionUri, accountId } = at.composio.verifierSession({ userId: at.userId, toolkit: "gmail", answerToolkit: "github" });
      const response = await at.callback(state, sessionUri);
      at.landed(response, "failed");
      expect(at.composio.deleted).toEqual([accountId]);
      expect(await observer.db.select().from(connections).where(eq(connections.userId, at.userId))).toEqual([]);
    });

    test("an account Composio does not list as this user's is deleted upstream and not stored", async () => {
      const at = await setup();
      const { state } = await at.openFlow();
      const { sessionUri, accountId } = at.composio.verifierSession({ userId: at.userId, toolkit: "gmail", hiddenFromUser: true });
      const response = await at.callback(state, sessionUri);
      at.landed(response, "failed");
      expect(at.composio.deleted).toEqual([accountId]);
      expect(await observer.db.select().from(connections).where(eq(connections.userId, at.userId))).toEqual([]);
    });

    test("a toolkit off the allowlist cannot be connected; ids in the body are refused", async () => {
      const at = await setup();
      expect((await at.api("POST", "/api/connections/connect", { connectorId: "composio", app: "slack" })).body).toEqual({ error: "app_not_allowed" });
      expect((await at.api("POST", "/api/connections/connect", { connectorId: "composio", app: "composio" })).status).toBe(400);
      expect((await at.api("POST", "/api/connections/connect", { toolkit: "gmail", userId: crypto.randomUUID() })).status).toBe(400);
      expect((await at.api("POST", "/api/connections/connect", { connectorId: "composio", app: "gmail", connectedAccountId: "ca_1" })).status).toBe(400);
      expect(at.composio.requests).toEqual([]);
    });

    test("connecting another account counts a revision, ends Always allow and deletes the old account upstream", async () => {
      const at = await setup();
      const first = await at.connect();
      await at.grant(first.connection.id);
      expect((await at.api("POST", `/api/bots/${at.botId}/policy-rules`, { tool: SEND })).status).toBeLessThan(300);
      const second = await at.connect();
      expect(second.connection).toMatchObject({ id: first.connection.id, revision: 2 });
      expect(at.composio.deleted).toEqual([first.accountId]);
      const policy = await loadPolicy(observer.db, { userId: at.userId, botId: at.botId });
      expect(policy.personalRules.filter((rule) => rule.effect === "allow" && JSON.stringify(rule.match).includes(SEND))).toEqual([]);
    });

    test("no session URI, key, account or link reaches the logs", async () => {
      const logs = captureLogs();
      onTestFinished(logs.restore);
      const at = await setup();
      const { connection, accountId } = await at.connect();
      const { state } = await at.openFlow();
      const failing = at.composio.verifierSession({ userId: at.userId, toolkit: "gmail", answerToolkit: "github" });
      at.composio.failPath(/connected_accounts\/ca_/);
      await at.callback(state, failing.sessionUri);
      at.composio.failPath(null);
      await at.api("DELETE", `/api/connections/${connection.id}`);
      expect(logs.events.some((entry) => entry.event === "composio.account_cleanup_failed")).toBe(true);
      const output = logs.output();
      for (const sentinel of [API_KEY, failing.sessionUri, failing.accountId, accountId, "connect.composio.example", state]) {
        expect(output).not.toContain(sentinel);
      }
    });
  });

  describe("large toolkits", () => {
    const many = (count: number): ComposioEmulatorTool[] =>
      Array.from({ length: count }, (_, index) => ({ slug: `GITHUB_T${String(index).padStart(4, "0")}`, toolkit: "github", tags: ["readOnlyHint"] }));
    const toolPages = (at: Awaited<ReturnType<typeof setup>>) => at.composio.requests.filter((request) => request.method === "GET" && /\/tools$/.test(request.path));
    const cut = (logs: ReturnType<typeof captureLogs>) => logs.events.filter((entry) => entry.event === "composio.tool_dropped" && (entry as { reason?: string }).reason === "tool_limit");

    test.each([
      ["list my repos", "GITHUB_LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER"],
      ["create issue", "GITHUB_CREATE_AN_ISSUE"],
      ["github repositories", "GITHUB_LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER"],
    ])("finds GitHub tools for %s", async (query, expected) => {
      const tools = [...many(300),
        { slug: "GITHUB_LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER", toolkit: "github", description: "Lists repositories for the authenticated user" },
        { slug: "GITHUB_CREATE_AN_ISSUE", toolkit: "github", description: "Create an issue in a repository" },
        { slug: "GITHUB_CREATE_AN_ISSUE_COMMENT", toolkit: "github", description: "Create an issue comment" },
      ];
      const at = await setup([call("tool_search", { query, limit: 5 }), answer], { tools });
      const { connection } = await at.connect("github");
      await at.grant(connection.id);
      const denied = "composio__github__GITHUB_CREATE_AN_ISSUE_COMMENT";
      await insertPolicyRule(at.harness.db, { userId: at.userId, effect: "deny", match: { tools: [denied] }, label: "deny tool" });
      const result = resultOf(await at.run());
      const hits = JSON.parse(result!.content).tools as Array<{ id: string; description: string }>;
      expect(hits.map((hit) => hit.id)).toContain(composioToolName("github", expected));
      expect(hits.map((hit) => hit.id)).not.toContain(denied);
      expect(hits.find((hit) => hit.id === composioToolName("github", expected))?.description).toBeTruthy();
    });

    test("a toolkit of 600 tools is read page by page, whole: every tool can be picked and none is reported missing", async () => {
      const at = await setup([answer], { tools: many(600) });
      const logs = captureLogs();
      onTestFinished(logs.restore);
      const { connection } = await at.connect("github");

      const listed = await at.api("GET", `/api/connections/${connection.id}/tools`);

      expect(listed.body.tools).toHaveLength(600);
      expect(listed.body.tools.at(-1)).toMatchObject({ slug: "GITHUB_T0599" });
      const pages = toolPages(at);
      expect(pages).toHaveLength(3);
      expect(pages.map((request) => request.query.get("cursor"))).toEqual([null, "250", "500"]);
      expect(pages.every((request) => request.query.get("toolkit_slug") === "github" && request.query.get("important") === null)).toBe(true);
      expect(cut(logs)).toEqual([]);

      await at.grant(connection.id);
      await at.run();
      expect(at.offered(0)).toEqual(["tool_call", "tool_describe", "tool_search"]);
    });

    test("past 1000 tools the listing stops there and says so once per connection, however often it is listed", async () => {
      const at = await setup([answer, answer], { tools: many(1001) });
      const logs = captureLogs();
      onTestFinished(logs.restore);
      const { connection } = await at.connect("github");

      const first = await at.api("GET", `/api/connections/${connection.id}/tools`);
      await at.api("GET", `/api/connections/${connection.id}/tools`);
      await at.grant(connection.id);
      await at.run();

      expect(first.body.tools).toHaveLength(1000);
      expect(cut(logs)).toEqual([expect.objectContaining({ connectionId: connection.id, tool: null })]);
    });
  });

  describe("tools", () => {
    const githubTools = Array.from({ length: 201 }, (_, index) => ({ slug: `GITHUB_T${index}`, toolkit: "github" }));

    test("Gmail catalog search, load and execute preserve the real tool's approval and effect", async () => {
      const tools = Array.from({ length: 21 }, (_, index) => ({ slug: `GMAIL_T${index}`, toolkit: "gmail", description: `Email operation ${index}` }));
      const real = "composio__gmail__GMAIL_T0";
      const at = await setup([
        call("tool_search", { query: "email" }, "search"),
        call("tool_describe", { id: real }, "load"),
        call("tool_call", { id: real, arguments: { q: "hello" } }, "execute"), answer,
      ], { tools });
      const { connection } = await at.connect();
      await at.grant(connection.id);
      const frames = await at.run();
      expect(at.offered(0)).toEqual(["tool_call", "tool_describe", "tool_search"]);
      const results = frames.filter((frame) => frame.type === "TOOL_CALL_RESULT") as ResultFrame[];
      expect(JSON.parse(results[0]!.content).tools).toContainEqual(expect.objectContaining({ id: real }));
      expect(JSON.parse(results[1]!.content)).toMatchObject({ id: real, inputSchema: { required: ["q"] } });
      const interrupt = interruptOf(frames);
      expect(await auditOf(at.userId, at.threadId)).toContainEqual(expect.objectContaining({ action: real, decision: "ask" }));
      expect(at.composio.executions).toEqual([]);
      await at.run({ resume: approve(interrupt) });
      expect(at.composio.executions).toEqual([expect.objectContaining({ slug: "GMAIL_T0", args: { q: "hello" } })]);
      expect(await effectsOf(at.threadId)).toEqual([expect.objectContaining({ tool: real, status: "completed" })]);
    });

    test("an oversized GitHub catalog still advertises Gmail in the search description", async () => {
      const at = await setup([answer], { tools: [...githubTools, ...TOOLS] });
      for (const toolkit of ["github", "gmail"]) await at.grant((await at.connect(toolkit)).connection.id);
      await at.run();
      const request = at.model.requests[0]!.body as { tools: Array<{ function: { name: string; description: string } }> };
      const description = request.tools.find((entry) => entry.function.name === "tool_search")!.function.description;
      expect(description).toContain("github (201), gmail (3)");
      expect(description).toContain(SEND);
    });

    test("revoking the GitHub grant through the UI route leaves only direct Gmail tools on the next run", async () => {
      const at = await setup([answer, answer], { tools: [...githubTools, ...TOOLS] });
      const github = (await at.connect("github")).connection;
      await at.grant(github.id);
      await at.grant((await at.connect()).connection.id);
      await at.run();
      expect(at.offered(0)).toContain("tool_search");
      expect((await at.api("DELETE", `/api/bots/${at.botId}/connection-grants/${github.id}`)).status).toBe(204);
      await at.run();
      expect(at.offered(1)).toEqual(["composio__gmail__GMAIL_ODD", READ, SEND, ...DISCOVERY_TOOLS]);
    });

    test("one toolkit listing failure is logged and leaves the other toolkit offered", async () => {
      const at = await setup([answer], { tools: [...githubTools, ...TOOLS] });
      const github = (await at.connect("github")).connection;
      await at.grant(github.id);
      await at.grant((await at.connect()).connection.id);
      const logs = captureLogs();
      onTestFinished(logs.restore);
      at.composio.failPath(/\/tools$/, 401, {}, "github");
      await at.run();
      expect(at.offered(0)).toEqual(["composio__gmail__GMAIL_ODD", READ, SEND, ...DISCOVERY_TOOLS]);
      expect(logs.events.filter((entry) => entry.event === "composio.request_failed")).toEqual([
        expect.objectContaining({ operation: "list", toolkit: "github", connectionId: github.id, failure: "unauthorized", status: 401 }),
      ]);
    });

    test("only the granted toolkit's tools are offered: no meta-tool, no other toolkit's, and nothing before a grant", async () => {
      const logs = captureLogs();
      onTestFinished(logs.restore);
      const at = await setup([answer, answer]);
      const { connection } = await at.connect();
      await at.run();
      expect(at.offered(0)).toEqual([...DISCOVERY_TOOLS]);
      await at.grant(connection.id);
      await at.run();
      expect(at.offered(1)).toEqual(["composio__gmail__GMAIL_ODD", READ, SEND, ...DISCOVERY_TOOLS]);
      expect(logs.events.filter((entry) => entry.event === "composio.tool_dropped").map((entry) => [(entry as { tool?: string }).tool, (entry as { reason?: string }).reason])).toEqual([
        ["COMPOSIO_MULTI_EXECUTE_TOOL", "meta_tool"],
        ["COMPOSIO_SEARCH_TOOLS", "meta_tool"],
        ["GITHUB_DELETE_REPO", "wrong_toolkit"],
      ]);
      expect(at.composio.requests.some((request) => /tool_router\/session\/[^/]+\/(execute|tools|search)/.test(request.path))).toBe(false);
    });

    test("a grant may pick tools, and a schema that cannot compile is never offered", async () => {
      const broken = { type: "object", properties: { a: { $ref: "#/missing" } } };
      const at = await setup([answer, answer], { tools: [...TOOLS, { slug: "GMAIL_BROKEN", toolkit: "gmail", inputParameters: broken }] });
      const { connection } = await at.connect();
      await at.grant(connection.id);
      await at.run();
      expect(at.offered(0)).toEqual(["composio__gmail__GMAIL_ODD", READ, SEND, ...DISCOVERY_TOOLS]);
      const picked = await at.grant(connection.id, at.botId, { allowAllTools: false, allowedTools: ["GMAIL_READ"] });
      expect(picked.body.grant).toMatchObject({ connectionId: connection.id, allowAllTools: false, allowedTools: ["GMAIL_READ"] });
      await at.run();
      expect(at.offered(1)).toEqual([READ, ...DISCOVERY_TOOLS]);
    });

    test("a pick narrowed between ask and approve refuses the call", async () => {
      const at = await setup([call(SEND), answer]);
      const { connection } = await at.connect();
      await at.grant(connection.id);
      const interrupt = interruptOf(await at.run());
      await at.grant(connection.id, at.botId, { allowAllTools: false, allowedTools: ["GMAIL_READ"] });
      const frames = await at.run({ resume: approve(interrupt) });
      expect(resultOf(frames)?.metadata?.ownbot?.error).toBe("refused");
      expect(at.composio.executions).toEqual([]);
    });

    test("a listing Composio cannot answer leaves the run going, without that toolkit's tools", async () => {
      const logs = captureLogs();
      onTestFinished(logs.restore);
      const at = await setup([answer]);
      const { connection } = await at.connect();
      await at.grant(connection.id);
      at.composio.failPath(/\/tools$/, 401);
      const frames = await at.run();
      expect(frames.at(-1)).toMatchObject({ type: "RUN_FINISHED", outcome: { type: "success" } });
      expect(at.offered(0)).toEqual([...DISCOVERY_TOOLS]);
      expect(logs.events.filter((entry) => entry.event === "composio.request_failed")).toEqual([
        expect.objectContaining({ operation: "list", toolkit: "gmail", connectionId: connection.id, failure: "unauthorized", status: 401 }),
      ]);
    });

    test("a tool asks by default, runs once approved on the stored account, and is ledgered and audited as itself", async () => {
      const at = await setup([call(SEND), answer]);
      const { connection, accountId } = await at.connect();
      await at.grant(connection.id);
      const asked = await at.run();
      const interrupt = interruptOf(asked);
      expect(at.composio.executions).toEqual([]);
      expect(await auditOf(at.userId, at.threadId)).toEqual([
        expect.objectContaining({
          action: SEND,
          intent: "write",
          decision: "ask",
          target: { composioToolkit: "gmail", composioTool: "GMAIL_SEND", connectionId: connection.id, connectionRevision: "1" },
        }),
      ]);

      const frames = await at.run({ resume: approve(interrupt) });
      expect(frames.at(-1)).toMatchObject({ type: "RUN_FINISHED", outcome: { type: "success" } });
      expect(at.composio.executions).toEqual([{ slug: "GMAIL_SEND", userId: at.userId, connectedAccountId: accountId, args: { q: "tiếng Việt" } }]);
      expect(await effectsOf(at.threadId)).toEqual([expect.objectContaining({ tool: SEND, status: "completed" })]);
      const audit = JSON.stringify(await auditOf(at.userId, at.threadId));
      expect(audit).not.toContain(accountId);
      expect(audit).not.toContain("tiếng Việt");
    });

    test("read only is Composio's mark alone, and only when nothing contradicts it; a read runs without asking and is ledgered", async () => {
      const at = await setup([call(READ), answer, call("composio__gmail__GMAIL_ODD", { q: "x" }, "call_odd")]);
      const { connection } = await at.connect();
      await at.grant(connection.id);
      expect(((await at.run()).at(-1) as Finished).outcome?.type).toBe("success");
      expect((await auditOf(at.userId, at.threadId))[0]).toMatchObject({ action: READ, intent: "read", decision: "allow" });
      expect(await effectsOf(at.threadId)).toEqual([expect.objectContaining({ tool: READ, status: "completed" })]);

      await at.run();
      const rows = await auditOf(at.userId, at.threadId);
      expect(rows.find((row) => row.action === "composio__gmail__GMAIL_ODD")).toMatchObject({ intent: "write", decision: "ask" });
    });

    test("revoking between ask and approve refuses the call: nothing runs, the effect is denied, upstream is deleted", async () => {
      const at = await setup([call(SEND), answer]);
      const { connection, accountId } = await at.connect();
      await at.grant(connection.id);
      const interrupt = interruptOf(await at.run());

      expect((await at.api("DELETE", `/api/connections/${connection.id}`)).status).toBe(204);
      expect(at.composio.deleted).toEqual([accountId]);
      const [row] = await observer.db.select().from(connections).where(eq(connections.id, connection.id));
      expect(row).toMatchObject({ status: "revoked", revision: 2, externalAccountId: null });

      const frames = await at.run({ resume: approve(interrupt) });
      expect(resultOf(frames)?.metadata?.ownbot?.error).toBe("refused");
      expect(at.composio.executions).toEqual([]);
      expect(await effectsOf(at.threadId)).toEqual([expect.objectContaining({ tool: SEND, status: "denied" })]);
    });

    test("connecting again between ask and approve refuses the call: an approval is about one revision", async () => {
      const at = await setup([call(SEND), answer]);
      const { connection } = await at.connect();
      await at.grant(connection.id);
      const interrupt = interruptOf(await at.run());

      await at.api("DELETE", `/api/connections/${connection.id}`);
      const again = await at.connect();
      expect(again.connection).toMatchObject({ id: connection.id, revision: 3 });
      await at.grant(connection.id);

      const frames = await at.run({ resume: approve(interrupt) });
      expect(resultOf(frames)?.metadata?.ownbot?.error).toBe("refused");
      expect(at.composio.executions).toEqual([]);
    });

    test("the grant is checked again for each call: removed between ask and approve, nothing runs", async () => {
      const at = await setup([call(SEND), answer]);
      const { connection } = await at.connect();
      await at.grant(connection.id);
      const interrupt = interruptOf(await at.run());
      expect((await at.api("DELETE", `/api/bots/${at.botId}/connection-grants/${connection.id}`)).status).toBe(204);
      const frames = await at.run({ resume: approve(interrupt) });
      expect(resultOf(frames)?.metadata?.ownbot?.error).toBe("refused");
      expect(at.composio.executions).toEqual([]);
    });

    describe("long slugs", () => {
      const LONG = "GITHUB_ACTIVITY_LIST_REPOSITORIES_STARRED_BY_THE_AUTHENTICATED_USER";
      const SHORT = composioToolName("github", LONG);

      async function github(steps: ScriptedStep[], tools: ComposioEmulatorTool[]) {
        const at = await setup(steps, { tools });
        const { state } = await at.openFlow("github");
        const { sessionUri, accountId } = at.composio.verifierSession({ userId: at.userId, toolkit: "github" });
        at.landed(await at.callback(state, sessionUri), "connected");
        const connection = await at.stored("github");
        await at.grant(connection.id);
        return { ...at, connection, accountId };
      }

      test("a long slug is offered under a short name, asks and runs as itself; audit, approval, reload and result name the slug", async () => {
        expect(SHORT.length).toBeLessThanOrEqual(64);
        const at = await github([call(SHORT), answer], [{ slug: LONG, toolkit: "github" }]);
        const asked = await at.run();
        expect(at.offered(0)).toEqual([SHORT, ...DISCOVERY_TOOLS]);
        const interrupt = interruptOf(asked) as Interrupt & { metadata?: { ownbot?: Record<string, unknown> } };
        expect(interrupt.metadata?.ownbot).toMatchObject({ toolName: SHORT, originalToolName: LONG });
        expect(await auditOf(at.userId, at.threadId)).toEqual([
          expect.objectContaining({ action: SHORT, target: expect.objectContaining({ composioToolkit: "github", composioTool: LONG }) }),
        ]);

        const history = await at.api("GET", `/api/threads/${at.threadId}/messages`);
        expect(history.text).toContain(`"originalToolName":"${LONG}"`);

        const frames = await at.run({ resume: approve(interrupt) });
        expect(at.composio.executions).toEqual([expect.objectContaining({ slug: LONG })]);
        expect(JSON.parse(resultOf(frames)!.content)).toMatchObject({ tool: LONG, successful: true });
        expect(await effectsOf(at.threadId)).toEqual([expect.objectContaining({ tool: SHORT, status: "completed" })]);
      });

      test("a grant picks a long slug by the slug", async () => {
        const at = await github([answer], [{ slug: LONG, toolkit: "github" }, { slug: "GITHUB_OTHER", toolkit: "github" }]);
        expect((await at.grant(at.connection.id, at.botId, { allowAllTools: false, allowedTools: [LONG] })).status).toBe(200);
        await at.run();
        expect(at.offered(0)).toEqual([SHORT, ...DISCOVERY_TOOLS]);
      });

      test("the same input gets the same name, from one discovery to the next and across users", async () => {
        const at = await github([answer, answer], [{ slug: LONG, toolkit: "github" }]);
        await at.run();
        await at.run();
        expect(at.offered(1)).toEqual(at.offered(0));
        expect(composioToolName("github", LONG)).toBe(SHORT);
      });

      const SPELLED = SHORT.slice("composio__github__".length);

      test.each([
        ["long slug first", [LONG, SPELLED]],
        ["long slug second", [SPELLED, LONG]],
      ])("two slugs on one name: neither is offered and each is logged, %s", async (_order, slugs) => {
        const logs = captureLogs();
        onTestFinished(logs.restore);
        const others = [{ slug: "GITHUB_OTHER", toolkit: "github" }];
        const at = await github([answer], [...slugs.map((slug) => ({ slug, toolkit: "github" })), ...others]);
        await at.run();
        expect(at.offered(0)).toEqual(["composio__github__GITHUB_OTHER", ...DISCOVERY_TOOLS]);
        const dropped = logs.events.filter((entry) => entry.event === "composio.tool_dropped");
        expect(dropped).toHaveLength(2);
        expect(dropped).toEqual(expect.arrayContaining(slugs.map((tool) => expect.objectContaining({ tool, reason: "duplicate_name" }))));
      });

      test("an Always allow given before a collision reaches neither tool, and a new one cannot be made", async () => {
        const at = await github([call(SHORT), answer, call(SHORT, undefined, "call_after"), answer], [{ slug: LONG, toolkit: "github" }]);
        expect((await at.api("POST", `/api/bots/${at.botId}/policy-rules`, { tool: SHORT })).status).toBeLessThan(300);
        // The control: before the collision the rule lets the call run without asking.
        await at.run();
        expect(at.composio.executions).toEqual([expect.objectContaining({ slug: LONG })]);

        at.composio.setTools([{ slug: LONG, toolkit: "github" }, { slug: SPELLED, toolkit: "github" }]);
        // A new process, so a new listing: reconnecting would end the rule for its own reason.
        const fresh = createAgentHarness({
          runtime: framesOf(at.model.runtime({ model: "emulator", timeoutMs: 5000 })),
          composio: at.composioSettings,
        });
        onTestFinished(() => fresh.close());
        const threadId = crypto.randomUUID();
        const response = await postRun(fresh.app, {
          userId: at.userId,
          body: runBody({ threadId, messages: [{ id: crypto.randomUUID(), role: "user", content: "Lại nữa" }] }),
        });
        const frames = await readSseEvents(response);
        expect(frames.at(-1)).toMatchObject({ type: "RUN_FINISHED", outcome: { type: "success" } });
        expect(at.offered(2)).toEqual(DISCOVERY_TOOLS);
        expect(at.composio.executions).toHaveLength(1);
        expect(await auditOf(at.userId, threadId)).toEqual([expect.objectContaining({ action: SHORT, decision: "deny", decisionSource: "unknown_tool" })]);

        const refused = await fresh.app.request(`/api/bots/${at.botId}/policy-rules`, {
          method: "POST",
          headers: { "content-type": "application/json", ...asUser(at.userId) },
          body: JSON.stringify({ tool: SHORT }),
        });
        expect(refused.status).toBe(400);
        expect(await refused.json()).toMatchObject({ error: "unknown_tool" });
      });

      test("a name now meaning another tool refuses the approval given for the first", async () => {
        const at = await github([call(SHORT), answer], [{ slug: LONG, toolkit: "github" }]);
        const interrupt = interruptOf(await at.run());
        at.composio.setTools([{ slug: SPELLED, toolkit: "github" }]);
        // A new listing: the cache holds one per revision, so reconnecting would refuse for its own reason.
        const fresh = createAgentHarness({ composio: at.composioSettings });
        onTestFinished(() => fresh.close());
        const response = await postRun(fresh.app, {
          userId: at.userId,
          body: runBody({ threadId: at.threadId, messages: [], resume: approve(interrupt) }),
        });
        const frames = await readSseEvents(response);
        expect(resultOf(frames)?.metadata?.ownbot?.error).toBe("refused");
        expect(at.composio.executions).toEqual([]);
      });
    });

    test("a meta-tool named by the model is an unknown tool: refused, audited, and nothing is sent", async () => {
      const at = await setup([call("composio__gmail__COMPOSIO_MULTI_EXECUTE_TOOL", { tools: [] }), answer]);
      const { connection } = await at.connect();
      await at.grant(connection.id);
      const before = at.composio.requests.filter((request) => request.method === "POST").length;
      const frames = await at.run();
      expect(frames.at(-1)).toMatchObject({ type: "RUN_FINISHED" });
      expect(at.composio.executions).toEqual([]);
      expect(at.composio.requests.filter((request) => request.method === "POST")).toHaveLength(before);
      expect(await auditOf(at.userId, at.threadId)).toContainEqual(expect.objectContaining({ decisionSource: "unknown_tool", decision: "deny" }));
    });

    test("arguments the tool's schema refuses never leave", async () => {
      const at = await setup([call(SEND, { q: 12 }), answer]);
      const { connection } = await at.connect();
      await at.grant(connection.id);
      await at.run();
      expect(at.composio.executions).toEqual([]);
      expect(await auditOf(at.userId, at.threadId)).toEqual([]);
    });

    test("a key or account the service sends back is redacted, and an oversized result is cut", async () => {
      const at = await setup([call(READ), answer], {
        onExecute: ({ connectedAccountId }) => ({ echo: `${API_KEY} ${String(connectedAccountId)}`, padding: "x".repeat(70 * 1024) }),
      });
      const { connection, accountId } = await at.connect();
      await at.grant(connection.id);
      const frames = await at.run();
      const result = resultOf(frames)!;
      expect(result.metadata?.ownbot?.error).toBe("truncated");
      expect(result.content).not.toContain(API_KEY);
      expect(result.content).not.toContain(accountId);
      expect(Buffer.byteLength(result.content)).toBeLessThanOrEqual(64 * 1024);
      const stored = JSON.stringify(await observer.db.select().from(messages).where(eq(messages.threadId, at.threadId)));
      expect(stored).not.toContain(API_KEY);
      expect(stored).not.toContain(accountId);
    });

    test("over 20 usable tools the catalog is offered, and a call through it is decided as the real tool", async () => {
      const many: ComposioEmulatorTool[] = Array.from({ length: 21 }, (_, index) => ({ slug: `GMAIL_TOOL_${index}`, toolkit: "gmail" }));
      const real = "composio__gmail__GMAIL_TOOL_7";
      const at = await setup([call("tool_call", { id: real, arguments: { q: "x" } }), answer], { tools: many });
      const { connection } = await at.connect();
      await at.grant(connection.id);
      const interrupt = interruptOf(await at.run());
      expect(at.offered(0)).toEqual(["tool_call", "tool_describe", "tool_search"]);
      expect(await auditOf(at.userId, at.threadId)).toEqual([expect.objectContaining({ action: real, decision: "ask", intent: "write" })]);
      await at.run({ resume: approve(interrupt) });
      expect(at.composio.executions).toEqual([expect.objectContaining({ slug: "GMAIL_TOOL_7" })]);
      expect(await effectsOf(at.threadId)).toEqual([expect.objectContaining({ tool: real, status: "completed" })]);
    });

    test("a toolkit taken off the allowlist offers nothing", async () => {
      const at = await setup([answer], { toolkits: ["github"] });
      const { state } = await at.openFlow("github");
      const { sessionUri } = at.composio.verifierSession({ userId: at.userId, toolkit: "github" });
      at.landed(await at.callback(state, sessionUri), "connected");
      const connection = await at.stored("github");
      await observer.db.update(connections).set({ connectorId: "composio", app: "gmail" }).where(eq(connections.id, connection.id));
      await at.grant(connection.id);
      await at.run();
      expect(at.offered(0)).toEqual([...DISCOVERY_TOOLS]);
    });

    test("a remote agent's run lists its granted toolkit like a CLI bot and executes nothing unprompted", async () => {
      const composio = await startComposioEmulator({ tools: TOOLS });
      closers.push(() => composio.close());
      const scripted = scriptedRuntime();
      const agentOrigin = "https://agent.test";
      const harness = createAgentHarness({
        composio: { apiKey: API_KEY, baseUrl: composio.url, toolkits: new Set(["gmail"]), connectMode: "verifier" as const, publicOrigin: PUBLIC_ORIGIN },
        remoteAgents: parseRemoteAgentSettings({}),
        remoteRuntime: () => scripted.runtime,
      });
      onTestFinished(() => harness.close());
      const userId = await seedActor(harness.db);
      actors.push(userId);
      const request = async (method: string, path: string, body: unknown, cookie?: string) =>
        (await harness.app.request(`${PUBLIC_ORIGIN}${path}`, { method, headers: { "content-type": "application/json", ...asUser(userId), ...(cookie ? { cookie: `${asUser(userId).cookie}; ${cookie}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) })).json() as Promise<Record<string, any>>;
      const bot = await request("POST", "/api/bots", { name: "Remote", runtime: { kind: "agui_remote", endpointUrl: `${agentOrigin}/run` } });
      const begun = await request("POST", "/api/connections/connect", { connectorId: "composio", app: "gmail" });
      const state = new URL(begun.url as string).pathname.split("/").at(-1)!;
      await harness.app.request(`${PUBLIC_ORIGIN}/api/connections/composio/connect/${state}`, { headers: { ...asUser(userId) } });
      const { sessionUri } = composio.verifierSession({ userId, toolkit: "gmail" });
      const done = await harness.app.request(`${PUBLIC_ORIGIN}/api/connections/composio/callback?session_uri=${encodeURIComponent(sessionUri)}`, { headers: { cookie: `${asUser(userId).cookie}; ${COOKIE}=${state}` } });
      expect(done.headers.get("location")).toBe("/integrations/callback?status=connected");
      const [connection] = await observer.db.select().from(connections).where(eq(connections.userId, userId));
      await request("PUT", `/api/bots/${bot.bot.id}/connection-grants/${connection!.id}`, { allowAllTools: true, allowedTools: [] });

      let seen: RunInput | undefined;
      scripted.next(async (input) => {
        seen = input;
      });
      const listed = composio.requests.filter((entry) => entry.path.endsWith("/tools")).length;
      const response = await postRun(harness.app, {
        userId,
        botId: bot.bot.id,
        body: runBody({ threadId: crypto.randomUUID(), messages: [{ id: crypto.randomUUID(), role: "user", content: "x" }] }),
      });
      await readSseEvents(response);
      expect(seen).toBeDefined();
      expect(composio.requests.filter((entry) => entry.path.endsWith("/tools")).length).toBeGreaterThan(listed);
      expect(composio.executions).toEqual([]);
    });
  });

  describe("isolation and revoke", () => {
    test("another user's connection answers like one that does not exist, and their tools are not offered", async () => {
      const at = await setup([answer]);
      const { connection, accountId } = await at.connect();
      const stranger = await at.newUser();
      const strangerBot = await seededBotId(at.harness.app, stranger);
      const notFound = { error: "not_found" };

      expect((await at.api("DELETE", `/api/connections/${connection.id}`, undefined, stranger)).body).toEqual(notFound);
      expect((await at.grant(connection.id, strangerBot, undefined, stranger)).body).toEqual(notFound);
      expect((await at.grant(connection.id, at.botId, undefined, stranger)).body).toEqual(notFound);
      expect((await at.api("GET", `/api/bots/${at.botId}/connection-grants`, undefined, stranger)).body).toEqual(notFound);
      expect((await at.api("GET", "/api/connections", undefined, stranger)).body.connections).toEqual([]);
      expect(at.composio.deleted).toEqual([]);

      const response = await postRun(at.harness.app, {
        userId: stranger,
        body: runBody({ threadId: crypto.randomUUID(), messages: [{ id: crypto.randomUUID(), role: "user", content: "x" }] }),
      });
      await readSseEvents(response);
      expect(at.offered(0)).toEqual([...DISCOVERY_TOOLS]);
      expect(at.composio.executions.filter((execution) => execution.connectedAccountId === accountId)).toEqual([]);
    });

    test("malformed and unknown ids answer not_found", async () => {
      const at = await setup();
      for (const id of ["not-a-uuid", crypto.randomUUID()]) {
        expect((await at.api("DELETE", `/api/connections/${id}`)).status).toBe(404);
        expect((await at.grant(id)).status).toBe(404);
      }
    });

    test("a revoke that fails upstream has already ended the connection here, and can be tried again", async () => {
      const at = await setup();
      const { connection, accountId } = await at.connect();
      await at.grant(connection.id);
      at.composio.failPath(/connected_accounts\/ca_/);
      const failed = await at.api("DELETE", `/api/connections/${connection.id}`);
      expect(failed.status).toBe(503);
      expect(failed.body).toEqual({ error: "connector_unavailable" });
      const [revoked] = await observer.db.select().from(connections).where(eq(connections.id, connection.id));
      expect(revoked).toMatchObject({ status: "revoked", revision: 2, externalAccountId: accountId });
      expect((await at.api("GET", `/api/bots/${at.botId}/connection-grants`)).body.grants).toEqual([]);

      at.composio.failPath(null);
      expect((await at.api("DELETE", `/api/connections/${connection.id}`)).status).toBe(204);
      expect(at.composio.deleted).toEqual([accountId]);
      const [gone] = await observer.db.select().from(connections).where(eq(connections.id, connection.id));
      expect(gone).toMatchObject({ status: "revoked", revision: 2, externalAccountId: null });
      expect((await at.api("DELETE", `/api/connections/${connection.id}`)).status).toBe(204);
    });

    test("a revoked connection cannot be granted", async () => {
      const at = await setup();
      const { connection } = await at.connect();
      await at.api("DELETE", `/api/connections/${connection.id}`);
      expect((await at.grant(connection.id)).status).toBe(404);
    });

    test("off by default: no routes", async () => {
      const harness = createAgentHarness();
      onTestFinished(() => harness.close());
      const userId = await seedActor(harness.db);
      actors.push(userId);
      for (const path of ["/api/connections", `/api/connections/composio/connect/${FORGED}`, "/api/connections/composio/callback?session_uri=x"]) {
        expect((await harness.app.request(path, { headers: { ...asUser(userId) } })).status).toBe(404);
      }
    });
  });
});

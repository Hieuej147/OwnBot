import { type ScriptedTurns, scriptTurns } from "../fixtures/scripted-turns.ts";
import type { BaseEvent } from "@ag-ui/core";
import { HTTPException } from "hono/http-exception";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  archiveBot,
  archiveThread,
  createBot,
  createRun,
  createThread,
  deleteUsersByIds,
} from "@ownbot/db";
import { GuardedHttpError, SseError } from "@ownbot/adapters";
import { DialRefusedError } from "@ownbot/runner/executor/agent-runtime.ts";
import { FrameRefusedError } from "@ownbot/runner/executor/run-executor.ts";
import { IngressError } from "@ownbot/runner/agui/ingress.ts";
import { captureLogs } from "@ownbot/runner/logging/memory-sink.ts";
import { framesOf } from "@ownbot/runner/executor/internal-runtime.ts";
import {
  type AgentHarness,
  createAgentHarness,
  readSseEvents,
  runBody,
  scriptedRuntime,
  seedActor,
  sseEvents,
} from "./index.ts";
import { askBefore, asUser } from "./harness.ts";
import { seedBot } from "@ownbot/db/test-seed";

/**
 * Characterization of the HTTP error contract: the exact status, content-type and
 * body bytes of every error a request gets before a response is made, and what an SSE stream does
 * when a run fails after its headers went out. Refactors of the error mapping must keep these.
 */

const enabled = process.env.VERIFY_DATABASE === "1";

const JSON_TYPE = "application/json";
const TEXT_TYPE = "text/plain;charset=UTF-8";
const SSE_TYPE = "text/event-stream";
const THUMBS_UP = "\u{1F44D}";
const NOT_FOUND = { error: "not_found" };

interface Expected {
  status: number;
  contentType: string | null;
  /** The body bytes: a value is the JSON.stringify of it (key order included), a string the text itself. */
  body: unknown;
}

async function expectExact(response: Response, expected: Expected): Promise<void> {
  const text = await response.text();
  expect({ status: response.status, contentType: response.headers.get("content-type"), text }).toEqual({
    status: expected.status,
    contentType: expected.contentType,
    text: typeof expected.body === "string" ? expected.body : JSON.stringify(expected.body),
  });
}

const json = (status: number, body: unknown): Expected => ({ status, contentType: JSON_TYPE, body });

describe.skipIf(!enabled)("HTTP error contract (Postgres)", () => {
  let scripted: ReturnType<typeof scriptedRuntime>;
  let harness: AgentHarness;
  let llm: AgentHarness;
  let emulator: ScriptedTurns;
  const actors: string[] = [];

  /** The owner's resources; the other actor reaches each of them only through a 404. */
  const fx = {
    owner: "",
    other: "",
    otherBot: "",
    bot: "",
    secondBot: "",
    archivedBot: "",
    thread: "",
    messageId: "",
    runId: "",
    archivedThread: "",
    archivedMessageId: "",
    ruleId: "",
  };

  const request = (
    app: AgentHarness["app"],
    method: string,
    path: string,
    input: { userId?: string; body?: string } = {},
  ): Promise<Response> =>
    Promise.resolve(
      app.request(path, {
        method,
        headers: {
          ...(input.userId !== undefined ? { ...asUser(input.userId) } : {}),
          ...(input.body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(input.body !== undefined ? { body: input.body } : {}),
      }),
    );

  const userMessage = (text: string, id: string = crypto.randomUUID()) => ({ id, role: "user", content: text });

  /** Plays one completed run on a new thread of `botId`; returns its ids. */
  async function completedThread(userId: string, botId: string) {
    const threadId = crypto.randomUUID();
    const runId = crypto.randomUUID();
    const messageId = crypto.randomUUID();
    scripted.next(async (input, emit) => {
      await emit({ type: "run.completed", payload: { threadId: input.threadId, runId: input.runId } });
    });
    const response = await request(harness.app, "POST", `/api/agents/${botId}/runs`, {
      userId,
      body: runBody({ threadId, runId, messages: [userMessage("xin chào", messageId)] }),
    });
    expect(response.status).toBe(200);
    expect((await readSseEvents(response)).at(-1)?.type).toBe("RUN_FINISHED");
    await harness.runs.drain();
    return { threadId, runId, messageId };
  }

  beforeAll(async () => {
    scripted = scriptedRuntime();
    harness = createAgentHarness({ runtime: scripted.runtime });
    emulator = scriptTurns([
      {
        response: {
          kind: "tool-calls",
          text: ["Đổi tên."],
          calls: [{ id: "call_rename", name: "rename_thread", arguments: '{"title":"Kế hoạch"}' }],
        },
      },
    ]);
    llm = createAgentHarness({
      runtime: framesOf(emulator.runtime({ model: "emulator",
        timeoutMs: 5000, })),
    });

    // Test-only routes outside /api (no auth), to reach app.onError with errors no route throws today.
    harness.app.get("/__test/http-exception/message", () => {
      throw new HTTPException(403, { message: "forbidden here" });
    });
    harness.app.get("/__test/http-exception/response", () => {
      throw new HTTPException(418, {
        res: new Response("short and stout", { status: 418, headers: { "content-type": "text/x-teapot", "x-kept": "1" } }),
      });
    });
    const unmapped: Record<string, () => Error> = {
      plain: () => new Error("secret sk-live-123 at postgres://u:p@h/db"),
      ingress: () => new IngressError("invalid_event"),
      sse: () => new SseError("event_too_large"),
      llm: () => new Error("provider said no"),
      "guarded-http": () => new GuardedHttpError("connect_failed"),
      "dial-refused": () => new DialRefusedError(),
      "frame-refused": () => new FrameRefusedError("unknown_message"),
    };
    for (const [name, make] of Object.entries(unmapped)) {
      harness.app.get(`/__test/throw/${name}`, () => {
        throw make();
      });
    }

    fx.owner = await seedActor(harness.db);
    await askBefore(harness.db, fx.owner, ["rename_thread"]);
    fx.other = await seedActor(harness.db);
    actors.push(fx.owner, fx.other);
    fx.bot = (await seedBot(harness.db, { userId: fx.owner })).id;
    fx.otherBot = (await seedBot(harness.db, { userId: fx.other })).id;
    fx.secondBot = (await createBot(harness.db, { userId: fx.owner, name: "Second" })).id;
    fx.archivedBot = (await createBot(harness.db, { userId: fx.owner, name: "Archived" })).id;
    await archiveBot(harness.db, { botId: fx.archivedBot, userId: fx.owner });

    const live = await completedThread(fx.owner, fx.bot);
    fx.thread = live.threadId;
    fx.runId = live.runId;
    fx.messageId = live.messageId;
    const archived = await completedThread(fx.owner, fx.bot);
    fx.archivedThread = archived.threadId;
    fx.archivedMessageId = archived.messageId;
    await archiveThread(harness.db, { threadId: fx.archivedThread, userId: fx.owner });

    const rule = await request(harness.app, "POST", `/api/bots/${fx.bot}/policy-rules`, {
      userId: fx.owner,
      body: JSON.stringify({ tool: "get_current_time" }),
    });
    expect(rule.status).toBeLessThan(300);
    fx.ruleId = ((await rule.json()) as { rule: { id: string } }).rule.id;
  });

  afterAll(async () => {
    await harness?.runs.drain();
    await llm?.runs.drain();
    if (harness) await deleteUsersByIds(harness.db, actors);
    await harness?.handle.close();
    await llm?.handle.close();
    await emulator?.stop();
  });

  describe("404 concealment: a malformed id, an unknown id and the other actor's id answer the same bytes", () => {
    type Target = { method: string; path: (id: string) => string; body?: () => string; owned: () => string; ownerStatus?: number };
    const runInput = () => runBody({ threadId: crypto.randomUUID(), messages: [] });
    const targets: Record<string, Target> = {
      "GET /api/bots/:id": { method: "GET", path: (id) => `/api/bots/${id}`, owned: () => fx.bot, ownerStatus: 200 },
      "PATCH /api/bots/:id": { method: "PATCH", path: (id) => `/api/bots/${id}`, body: () => JSON.stringify({ name: "x" }), owned: () => fx.bot },
      "DELETE /api/bots/:id": { method: "DELETE", path: (id) => `/api/bots/${id}`, owned: () => fx.secondBot },
      "GET /api/bots/:botId/threads": { method: "GET", path: (id) => `/api/bots/${id}/threads`, owned: () => fx.bot, ownerStatus: 200 },
      "POST /api/bots/:botId/threads": { method: "POST", path: (id) => `/api/bots/${id}/threads`, body: () => "{}", owned: () => fx.bot },
      "GET /api/bots/:botId/policy-rules": { method: "GET", path: (id) => `/api/bots/${id}/policy-rules`, owned: () => fx.bot, ownerStatus: 200 },
      "POST /api/bots/:botId/policy-rules": {
        method: "POST",
        path: (id) => `/api/bots/${id}/policy-rules`,
        body: () => JSON.stringify({ tool: "get_current_time" }),
        owned: () => fx.bot,
      },
      "DELETE /api/bots/:botId/policy-rules/:ruleId (bot)": {
        method: "DELETE",
        path: (id) => `/api/bots/${id}/policy-rules/${fx.ruleId}`,
        owned: () => fx.bot,
      },
      "POST /api/agents/:botId/runs": { method: "POST", path: (id) => `/api/agents/${id}/runs`, body: runInput, owned: () => fx.bot },
      "GET /api/threads/:id/messages": { method: "GET", path: (id) => `/api/threads/${id}/messages`, owned: () => fx.thread, ownerStatus: 200 },
      "GET /api/threads/:id/events": { method: "GET", path: (id) => `/api/threads/${id}/events?after=0`, owned: () => fx.thread, ownerStatus: 200 },
      "GET /api/threads/:id/export": { method: "GET", path: (id) => `/api/threads/${id}/export?format=json`, owned: () => fx.thread, ownerStatus: 200 },
      "PATCH /api/threads/:id": { method: "PATCH", path: (id) => `/api/threads/${id}`, body: () => JSON.stringify({ title: "x" }), owned: () => fx.thread },
      "DELETE /api/threads/:id": { method: "DELETE", path: (id) => `/api/threads/${id}`, owned: () => fx.thread },
      "POST /api/threads/:id/messages/:messageId/reactions": {
        method: "POST",
        path: (id) => `/api/threads/${id}/messages/${fx.messageId}/reactions`,
        body: () => JSON.stringify({ emoji: THUMBS_UP }),
        owned: () => fx.thread,
      },
      "DELETE /api/threads/:id/messages/:messageId/reactions/:emoji": {
        method: "DELETE",
        path: (id) => `/api/threads/${id}/messages/${fx.messageId}/reactions/${encodeURIComponent(THUMBS_UP)}`,
        owned: () => fx.thread,
      },
      "POST /api/threads/:threadId/runs/:runId/stop (thread)": {
        method: "POST",
        path: (id) => `/api/threads/${id}/runs/${fx.runId}/stop`,
        owned: () => fx.thread,
      },
    };

    test.each(Object.keys(targets))("%s", async (name) => {
      const target = targets[name]!;
      const ids = { malformed: "not-a-uuid", unknown: crypto.randomUUID(), "other actor's": target.owned() };
      for (const id of Object.values(ids)) {
        const response = await request(harness.app, target.method, target.path(id), {
          userId: fx.other,
          ...(target.body ? { body: target.body() } : {}),
        });
        await expectExact(response, json(404, NOT_FOUND));
      }
      if (target.ownerStatus !== undefined) {
        const owner = await request(harness.app, target.method, target.path(target.owned()), { userId: fx.owner });
        expect(owner.status).toBe(target.ownerStatus);
        await owner.body?.cancel();
      }
    });

    test("a rule or run id that is malformed, unknown or another actor's, under the actor's own bot or thread", async () => {
      const otherRule = await request(harness.app, "POST", `/api/bots/${fx.otherBot}/policy-rules`, {
        userId: fx.other,
        body: JSON.stringify({ tool: "get_current_time" }),
      });
      const otherRuleId = ((await otherRule.json()) as { rule: { id: string } }).rule.id;
      for (const ruleId of ["not-a-uuid", crypto.randomUUID(), otherRuleId]) {
        await expectExact(
          await request(harness.app, "DELETE", `/api/bots/${fx.bot}/policy-rules/${ruleId}`, { userId: fx.owner }),
          json(404, NOT_FOUND),
        );
      }
      for (const runId of ["not-a-uuid", crypto.randomUUID()]) {
        await expectExact(
          await request(harness.app, "POST", `/api/threads/${fx.thread}/runs/${runId}/stop`, { userId: fx.owner }),
          json(404, NOT_FOUND),
        );
      }
      // A message id that is not of the thread: the reaction verdict, same bytes.
      await expectExact(
        await request(harness.app, "POST", `/api/threads/${fx.thread}/messages/${crypto.randomUUID()}/reactions`, {
          userId: fx.owner,
          body: JSON.stringify({ emoji: THUMBS_UP }),
        }),
        json(404, NOT_FOUND),
      );
    });

    test("IsolationError: the other actor runs on, reads and connects to the owner's thread through its own bot", async () => {
      await expectExact(
        await request(harness.app, "POST", `/api/agents/${fx.otherBot}/runs`, {
          userId: fx.other,
          body: runBody({ threadId: fx.thread, messages: [userMessage("hi")] }),
        }),
        json(404, NOT_FOUND),
      );
      await expectExact(await request(harness.app, "GET", `/api/threads/${fx.thread}/messages`, { userId: fx.other }), json(404, NOT_FOUND));
      await expectExact(await request(harness.app, "GET", `/api/threads/${fx.thread}/events`, { userId: fx.other }), json(404, NOT_FOUND));
    });
  });

  describe("HTTP error responses before streaming", () => {
    type Row = { send: () => Promise<Response>; expected: Expected };
    const as = (method: string, path: string, body?: string) => () =>
      request(harness.app, method, path, { userId: fx.owner, ...(body !== undefined ? { body } : {}) });
    const run = (botId: () => string, body: () => string) => () =>
      request(harness.app, "POST", `/api/agents/${botId()}/runs`, { userId: fx.owner, body: body() });

    const rows: Record<string, Row> = {
      "invalid JSON (bots)": { send: as("POST", "/api/bots", "{"), expected: json(400, { error: "invalid_json" }) },
      "invalid JSON (agent run)": { send: run(() => fx.bot, () => "{"), expected: json(400, { error: "invalid_json" }) },
      "invalid body keeps its issues": {
        send: as("POST", "/api/bots", JSON.stringify({ name: "", isDefault: true })),
        expected: json(400, {
          error: "invalid_body",
          issues: [
            { path: "name", message: "String must contain at least 1 character(s)" },
            { path: "", message: "Unrecognized key(s) in object: 'isDefault'" },
          ],
        }),
      },
      "RunInputError: not a RunAgentInput": {
        send: run(() => fx.bot, () => JSON.stringify({})),
        expected: json(400, { error: "invalid RunAgentInput body" }),
      },
      "RunInputError: threadId not a uuid": {
        send: run(() => fx.bot, () => runBody({ threadId: "t-1", messages: [] })),
        expected: json(400, { error: "threadId must be a uuid: t-1" }),
      },
      "RunInputError: an interrupt answered twice": {
        send: run(() => fx.bot, () => {
          const id = crypto.randomUUID();
          const entry = { interruptId: id, status: "cancelled" };
          return runBody({ threadId: crypto.randomUUID(), messages: [], resume: [entry, entry] });
        }),
        expected: json(400, { error: "invalid resume: an interrupt is answered twice" }),
      },
      "endpoint URL verdict": {
        send: as("POST", "/api/bots", JSON.stringify({ name: "Remote", runtime: { kind: "agui_remote", endpointUrl: "ftp://agent.example/run" } })),
        expected: json(400, { error: "invalid_endpoint_url", reason: "scheme_not_allowed" }),
      },
      "bot archived: run": { send: run(() => fx.archivedBot, () => runBody({ threadId: crypto.randomUUID(), messages: [] })), expected: json(409, { error: "bot_archived" }) },
      "bot archived: update": { send: () => as("PATCH", `/api/bots/${fx.archivedBot}`, JSON.stringify({ name: "x" }))(), expected: json(409, { error: "bot_archived" }) },
      "bot archived: create thread": { send: () => as("POST", `/api/bots/${fx.archivedBot}/threads`, "{}")(), expected: json(409, { error: "bot_archived" }) },
      "bot archived: allow rule (repo verdict)": {
        send: () => as("POST", `/api/bots/${fx.archivedBot}/policy-rules`, JSON.stringify({ tool: "get_current_time" }))(),
        expected: json(409, { error: "bot_archived" }),
      },
      "thread archived: run": {
        send: run(() => fx.bot, () => runBody({ threadId: fx.archivedThread, messages: [userMessage("hi")] })),
        expected: json(409, { error: "thread_archived" }),
      },
      "thread archived: rename": { send: () => as("PATCH", `/api/threads/${fx.archivedThread}`, JSON.stringify({ title: "x" }))(), expected: json(409, { error: "thread_archived" }) },
      "thread archived: reaction (repo verdict)": {
        send: () => as("POST", `/api/threads/${fx.archivedThread}/messages/${fx.archivedMessageId}/reactions`, JSON.stringify({ emoji: THUMBS_UP }))(),
        expected: json(409, { error: "thread_archived" }),
      },
      "thread of another bot": {
        send: run(() => fx.secondBot, () => runBody({ threadId: fx.thread, messages: [userMessage("hi")] })),
        expected: json(409, { error: "thread_bot_mismatch" }),
      },
      "an answer on a thread that does not exist": {
        send: run(() => fx.bot, () => runBody({ threadId: crypto.randomUUID(), messages: [], resume: [{ interruptId: crypto.randomUUID(), status: "cancelled" }] })),
        expected: json(400, { error: "unknown_interrupt" }),
      },
      "stop a finished run": { send: () => as("POST", `/api/threads/${fx.thread}/runs/${fx.runId}/stop`)(), expected: json(409, { error: "run_finished", status: "completed" }) },
      "connect: after is not a number": { send: () => as("GET", `/api/threads/${fx.thread}/events?after=abc`)(), expected: json(400, { error: "invalid_after" }) },
      "connect: after beyond the thread's last seq": { send: () => as("GET", `/api/threads/${fx.thread}/events?after=999999`)(), expected: json(400, { error: "invalid_after" }) },
      "policy: invalid JSON": { send: () => as("POST", `/api/bots/${fx.bot}/policy-rules`, "{")(), expected: json(400, { error: "invalid_json" }) },
      "policy: invalid body keeps issues": {
        send: () => as("POST", `/api/bots/${fx.bot}/policy-rules`, "{}")(),
        expected: json(400, { error: "invalid_body", issues: [{ path: "tool", message: "Required" }] }),
      },
      "policy: ownership precedes JSON parsing": {
        send: () => as("POST", `/api/bots/${fx.otherBot}/policy-rules`, "{")(),
        expected: json(404, NOT_FOUND),
      },
      "unknown tool": { send: () => as("POST", `/api/bots/${fx.bot}/policy-rules`, JSON.stringify({ tool: "rm_rf" }))(), expected: json(400, { error: "unknown_tool" }) },
      "unknown emoji": { send: () => as("DELETE", `/api/threads/${fx.thread}/messages/${fx.messageId}/reactions/x`)(), expected: json(400, { error: "unknown_emoji" }) },
      "export: no format": { send: () => as("GET", `/api/threads/${fx.thread}/export`)(), expected: json(400, { error: "invalid_format" }) },
      "export: two formats": { send: () => as("GET", `/api/threads/${fx.thread}/export?format=json&format=md`)(), expected: json(400, { error: "invalid_format" }) },
      "search: no query": { send: as("GET", "/api/search"), expected: json(400, { error: "invalid_query" }) },
      "search: blank query": { send: as("GET", "/api/search?q=%20"), expected: json(400, { error: "invalid_query" }) },
      "usage: unknown parameter": { send: as("GET", "/api/usage?tz=UTC"), expected: json(400, { error: "invalid_query" }) },
      "usage: range over 366 days": { send: as("GET", "/api/usage?from=2024-01-01&to=2025-12-31"), expected: json(400, { error: "invalid_query" }) },
      "usage: unknown provider": { send: as("GET", "/api/usage?provider=unknown"), expected: json(400, { error: "invalid_query" }) },
      "usage: repeated provider": { send: as("GET", "/api/usage?provider=claude&provider=codex"), expected: json(400, { error: "invalid_query" }) },
      "auth: no session": {
        send: () => request(harness.app, "GET", "/api/bots"),
        expected: json(401, { error: "unauthorized" }),
      },
      "auth: a session cookie with no session behind it": {
        send: () => request(harness.app, "GET", "/api/bots", { userId: crypto.randomUUID() }),
        expected: json(401, { error: "unauthorized" }),
      },
      "auth: a state-changing request from an untrusted origin": {
        send: async () => harness.app.request("/api/bots", { method: "POST", headers: { ...asUser(fx.owner), origin: "https://evil.example", "content-type": "application/json" }, body: "{}" }),
        expected: json(403, { error: "origin_refused" }),
      },
      "HTTPException with a message": {
        send: () => request(harness.app, "GET", "/__test/http-exception/message"),
        expected: { status: 403, contentType: TEXT_TYPE, body: "forbidden here" },
      },
    };

    test.each(Object.keys(rows))("%s", async (name) => {
      const row = rows[name]!;
      await expectExact(await row.send(), row.expected);
    });

    test("HTTPException with its own response: that response, headers included", async () => {
      const response = await request(harness.app, "GET", "/__test/http-exception/response");
      expect(response.headers.get("x-kept")).toBe("1");
      await expectExact(response, { status: 418, contentType: "text/x-teapot", body: "short and stout" });
    });

    test.each(["plain", "ingress", "sse", "llm", "guarded-http", "dial-refused", "frame-refused"])(
      "an error no route maps (%s): logged, opaque 500",
      async (name) => {
        const logged = captureLogs();
        try {
          const response = await request(harness.app, "GET", `/__test/throw/${name}`);
          await expectExact(response, json(500, { error: "internal_error" }));
          expect(logged.events).toHaveLength(1);
        } finally {
          logged.restore();
        }
      },
    );

    test("thread busy: 409 before any stream, the running run untouched", async () => {
      const threadId = crypto.randomUUID();
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      scripted.next(async (input, emit) => {
        await held;
        await emit({ type: "run.completed", payload: { threadId: input.threadId, runId: input.runId } });
      });
      const first = await request(harness.app, "POST", `/api/agents/${fx.bot}/runs`, {
        userId: fx.owner,
        body: runBody({ threadId, messages: [userMessage("one")] }),
      });
      expect(first.status).toBe(200);
      const reading = readSseEvents(first);

      const second = await request(harness.app, "POST", `/api/agents/${fx.bot}/runs`, {
        userId: fx.owner,
        body: runBody({ threadId, messages: [userMessage("two")] }),
      });
      await expectExact(second, json(409, { error: "thread_busy" }));

      release();
      expect((await reading).at(-1)?.type).toBe("RUN_FINISHED");
      await harness.runs.drain();
    });

    test("stop: a running row with no run playing here is 409 run_not_active", async () => {
      const thread = await createThread(harness.db, { userId: fx.owner, botId: fx.bot });
      const orphan = await createRun(harness.db, { threadId: thread.id, status: "running" });
      await expectExact(
        await request(harness.app, "POST", `/api/threads/${thread.id}/runs/${orphan.id}/stop`, { userId: fx.owner }),
        json(409, { error: "run_not_active" }),
      );
    });

    test("RunRefusedError: unknown_interrupt is 400, any other reason 409 with the reason", async () => {
      const threadId = crypto.randomUUID();
      const started = await request(llm.app, "POST", `/api/agents/${fx.bot}/runs`, {
        userId: fx.owner,
        body: runBody({ threadId, messages: [userMessage("Đổi tên cuộc trò chuyện")] }),
      });
      expect(started.status).toBe(200);
      const finished = (await readSseEvents(started)).at(-1) as BaseEvent & { outcome?: { type: string } };
      expect(finished.outcome?.type).toBe("interrupt");
      await llm.runs.drain();

      await expectExact(
        await request(llm.app, "POST", `/api/agents/${fx.bot}/runs`, {
          userId: fx.owner,
          body: runBody({ threadId, messages: [], resume: [{ interruptId: crypto.randomUUID(), status: "cancelled" }] }),
        }),
        json(400, { error: "unknown_interrupt" }),
      );
      await expectExact(
        await request(llm.app, "POST", `/api/agents/${fx.bot}/runs`, {
          userId: fx.owner,
          body: runBody({ threadId, messages: [userMessage("Còn đó không?")] }),
        }),
        json(409, { error: "interrupt_pending" }),
      );
    });
  });

  describe("SSE errors before and after headers are sent", () => {
    test("run: a runtime failure after the headers is a 200 stream ending in RUN_ERROR, never an HTTP error", async () => {
      const threadId = crypto.randomUUID();
      const runId = crypto.randomUUID();
      scripted.next(async () => {
        throw new Error("runtime exploded: sk-live-secret");
      });
      const logged = captureLogs();
      try {
        const response = await request(harness.app, "POST", `/api/agents/${fx.bot}/runs`, {
          userId: fx.owner,
          body: runBody({ threadId, runId, messages: [userMessage("hi")] }),
        });
        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toBe(SSE_TYPE);
        expect(response.headers.get("cache-control")).toBe("no-cache");
        const text = await response.text();
        expect(text).not.toContain("sk-live-secret");
        const frames = await readSseEvents(new Response(text));
        expect(frames.map((frame) => frame.type)).toEqual(["RUN_STARTED", "RUN_ERROR"]);
        expect(frames[1]).toEqual({ type: "RUN_ERROR", message: "The run failed because of an internal error.", code: "internal" });
        await harness.runs.drain();
      } finally {
        logged.restore();
      }
    });

    test("connect: a run failing after the headers ends the connected stream with RUN_ERROR, status 200", async () => {
      const threadId = crypto.randomUUID();
      let fail!: () => void;
      const failing = new Promise<void>((resolve) => (fail = resolve));
      scripted.next(async () => {
        await failing;
        throw new Error("runtime exploded later");
      });
      const logged = captureLogs();
      try {
        const run = await request(harness.app, "POST", `/api/agents/${fx.bot}/runs`, {
          userId: fx.owner,
          body: runBody({ threadId, messages: [userMessage("hi")] }),
        });
        expect(run.status).toBe(200);
        const connected = await request(harness.app, "GET", `/api/threads/${threadId}/events`, { userId: fx.owner });
        expect(connected.status).toBe(200);
        expect(connected.headers.get("content-type")).toBe(SSE_TYPE);
        const types: string[] = [];
        let last: BaseEvent | undefined;
        for await (const frame of sseEvents(connected)) {
          types.push(frame.type);
          last = frame;
          if (frame.type === "RUN_STARTED") fail();
        }
        expect(types).toEqual(["MESSAGES_SNAPSHOT", "RUN_STARTED", "RUN_ERROR"]);
        expect(last).toEqual({ type: "RUN_ERROR", message: "The run failed because of an internal error.", code: "internal" });
        await run.text();
        await harness.runs.drain();
      } finally {
        logged.restore();
      }
    });
  });
});

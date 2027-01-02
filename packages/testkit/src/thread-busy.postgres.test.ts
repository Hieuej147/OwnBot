import type { Hono } from "hono";
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { type Db, countMessages, createThread, deleteUsersByIds, loadThreadEvents, messages, runs, threads } from "@ownbot/db";
import { createApp } from "@ownbot/server";
import { eq } from "drizzle-orm";
import { type AgentHarness, createAgentHarness, postRun, readSseEvents, runBody, scriptedRuntime, seedActor } from "./harness.ts";
import { seedBot } from "@ownbot/db/test-seed";

/**
 * At most one running run per thread. Two runs posted at once on one thread:
 * exactly one streams, the other gets 409 thread_busy before any stream opens and leaves no row.
 */

const enabled = process.env.VERIFY_DATABASE === "1";
// These races pause one request inside its transaction while another runs. With one connection per
// pool the second request waits for the first, so the race cannot happen (pnpm test:postgres:single-connection).
const oneConnection = process.env.DB_POOL_MAX === "1";

/** The read of a thread by its id alone (getThreadById), whatever handle runs it. */
const isThreadByIdRead = (sql: string) => /from "threads" where "threads"\."id" = \$1 limit/.test(sql);

/**
 * `db`, with the first query whose SQL `matches` waiting for `gate` before it runs (`reached` is
 * called then), in a transaction too.
 */
function holdingDb(db: Db, matches: (sql: string) => boolean, gate: Promise<void>, reached: () => void): Db {
  let held = false;
  const query = <T extends object>(builder: T): T =>
    new Proxy(builder, {
      get(target, prop) {
        const value: unknown = Reflect.get(target, prop, target);
        if (typeof value !== "function") return value;
        const toSql = (target as { toSQL?: () => { sql: string } }).toSQL;
        if (prop === "then" && !held && typeof toSql === "function" && matches(toSql.call(target).sql)) {
          held = true;
          reached();
          return (ok: (value: unknown) => unknown, ko: (error: unknown) => unknown) =>
            gate.then(() => (target as PromiseLike<unknown>).then(ok, ko));
        }
        return (...args: unknown[]) => {
          const next: unknown = value.apply(target, args);
          return next && typeof next === "object" ? query(next) : next;
        };
      },
    });
  const handle = <T extends object>(source: T): T =>
    new Proxy(source, {
      get(target, prop) {
        const value: unknown = Reflect.get(target, prop, target);
        if (typeof value !== "function") return value;
        if (prop === "select") return (...args: unknown[]) => query(value.apply(target, args) as object);
        if (prop === "transaction") {
          return (run: (tx: object) => Promise<unknown>, config?: unknown) => value.call(target, (tx: object) => run(handle(tx)), config);
        }
        return value.bind(target);
      },
    });
  return handle(db);
}

describe.skipIf(!enabled)("one running run per thread (route, Postgres)", () => {
  let harness: AgentHarness;
  const scripted = scriptedRuntime();
  let userId: string;

  beforeAll(async () => {
    harness = createAgentHarness({ runtime: scripted.runtime });
    userId = await seedActor(harness.db);
  });

  // A test that fails mid-way leaves no run playing into the next one.
  afterEach(async () => {
    vi.restoreAllMocks();
    await harness?.runs.drain();
  });

  afterAll(async () => {
    if (!harness) return;
    await deleteUsersByIds(harness.db, [userId]);
    await harness.handle.close();
  });

  test("two concurrent POSTs: one streams, the other gets 409 thread_busy; no orphan rows", async () => {
    const bot = await seedBot(harness.db, { userId });
    const thread = await createThread(harness.db, { userId, botId: bot.id });
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    scripted.next(async (input, events) => {
      await held;
      await events({ type: "thread.message.created", payload: { threadId: input.threadId, runId: input.runId, messageId: "a1", role: "assistant" } });
      await events({ type: "thread.progress", payload: { threadId: input.threadId, runId: input.runId, messageId: "a1", delta: "xong" } });
      await events({ type: "run.completed", payload: { threadId: input.threadId, runId: input.runId } });
    });

    const post = (text: string) =>
      postRun(harness.app, {
        userId,
        botId: bot.id,
        body: runBody({ threadId: thread.id, messages: [{ id: crypto.randomUUID(), role: "user", content: text }] }),
      });
    const responses = await Promise.all([post("một"), post("hai")]);
    const streaming = responses.filter((response) => response.status === 200);
    const busy = responses.filter((response) => response.status === 409);
    expect(streaming).toHaveLength(1);
    expect(busy).toHaveLength(1);
    expect(busy[0]!.headers.get("content-type")).toContain("application/json");
    expect(await busy[0]!.json()).toEqual({ error: "thread_busy" });

    release();
    const frames = await readSseEvents(streaming[0]!);
    expect(frames.at(-1)?.type).toBe("RUN_FINISHED");

    const threadRuns = await harness.db.select().from(runs).where(eq(runs.threadId, thread.id));
    expect(threadRuns.map((run) => run.status)).toEqual(["completed"]);
    const stored = await loadThreadEvents(harness.db, { threadId: thread.id, userId });
    expect(new Set(stored.map((row) => row.runId))).toEqual(new Set([threadRuns[0]!.id]));
    // The winner's user message and reply; nothing of the refused request.
    expect(await countMessages(harness.db, { threadId: thread.id })).toBe(2);
  });

  test("once the run has ended, the thread takes a new run", async () => {
    const bot = await seedBot(harness.db, { userId });
    const thread = await createThread(harness.db, { userId, botId: bot.id });
    for (const text of ["một", "hai"]) {
      scripted.next(async (input, events) => {
        await events({ type: "run.completed", payload: { threadId: input.threadId, runId: input.runId } });
      });
      const response = await postRun(harness.app, {
        userId,
        botId: bot.id,
        body: runBody({ threadId: thread.id, messages: [{ id: crypto.randomUUID(), role: "user", content: text }] }),
      });
      expect(response.status).toBe(200);
      expect((await readSseEvents(response)).at(-1)?.type).toBe("RUN_FINISHED");
    }
  });

  test("two first runs at once on a new thread id: the thread is created once, one streams, the other gets 409", async () => {
    const bot = await seedBot(harness.db, { userId });
    const threadId = crypto.randomUUID();
    scripted.next(async (input, events) => {
      await events({ type: "run.completed", payload: { threadId: input.threadId, runId: input.runId } });
    });
    const post = (text: string) =>
      postRun(harness.app, {
        userId,
        botId: bot.id,
        body: runBody({ threadId, messages: [{ id: crypto.randomUUID(), role: "user", content: text }] }),
      });
    const responses = await Promise.all([post("một"), post("hai")]);
    expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
    const busy = responses.find((response) => response.status === 409)!;
    expect(await busy.json()).toEqual({ error: "thread_busy" });
    const streaming = responses.find((response) => response.status === 200)!;
    expect((await readSseEvents(streaming)).at(-1)?.type).toBe("RUN_FINISHED");
    const rows = await harness.db.select().from(threads).where(eq(threads.id, threadId));
    expect(rows.map((row) => row.userId)).toEqual([userId]);
  });

  test.skipIf(oneConnection)("the actor's first run creates the thread between the two reads of another first run: that one gets 409, not 404", async () => {
    const bot = await seedBot(harness.db, { userId });
    const threadId = crypto.randomUUID();
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    let reached!: () => void;
    const atGate = new Promise<void>((resolve) => (reached = resolve));
    // Request A plays on an app whose read of the thread by id alone waits for the gate.
    const gated = createApp({ durable: false, db: holdingDb(harness.db, isThreadByIdRead, gate, reached), runtime: scripted.runtime, runs: harness.runs });
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    scripted.next(async (input, events) => {
      await held;
      await events({ type: "run.completed", payload: { threadId: input.threadId, runId: input.runId } });
    });
    const post = (app: Hono, text: string) =>
      postRun(app, {
        userId,
        botId: bot.id,
        body: runBody({ threadId, messages: [{ id: crypto.randomUUID(), role: "user", content: text }] }),
      });
    try {
      const a = post(gated, "một");
      await atGate;
      // Request B creates the thread and starts its run while A waits between its reads.
      const b = await post(harness.app, "hai");
      expect(b.status).toBe(200);
      open();
      const refused = await a;
      expect(refused.status).toBe(409);
      expect(await refused.json()).toEqual({ error: "thread_busy" });
      release();
      expect((await readSseEvents(b)).at(-1)?.type).toBe("RUN_FINISHED");
    } finally {
      open();
      release();
    }
  });

  test.skipIf(oneConnection)("two users' first runs at once on one new thread id: one owns it, the other gets 404", async () => {
    const otherId = await seedActor(harness.db);
    try {
      const threadId = crypto.randomUUID();
      scripted.next(async (input, events) => {
        await events({ type: "run.completed", payload: { threadId: input.threadId, runId: input.runId } });
      });
      const requests = [userId, otherId].map((actor) => ({ actor, runId: crypto.randomUUID(), messageId: crypto.randomUUID() }));
      const started = vi.spyOn(harness.runs, "start");
      const responses = await Promise.all(
        requests.map(({ actor, runId, messageId }) =>
          postRun(harness.app, {
            userId: actor,
            body: runBody({ threadId, runId, messages: [{ id: messageId, role: "user", content: "chào" }] }),
          }),
        ),
      );
      expect(responses.map((response) => response.status).sort()).toEqual([200, 404]);
      const winner = requests[responses.findIndex((response) => response.status === 200)]!;
      const loser = requests.find((request) => request !== winner)!;
      expect((await readSseEvents(responses.find((response) => response.status === 200)!)).at(-1)?.type).toBe(
        "RUN_FINISHED",
      );
      const rows = await harness.db.select().from(threads).where(eq(threads.id, threadId));
      expect(rows.map((row) => row.userId)).toEqual([winner.actor]);
      // The refused request left nothing: no run row, no message, no run in the registry.
      const threadRuns = await harness.db.select().from(runs).where(eq(runs.threadId, threadId));
      expect(threadRuns.map((run) => run.id)).toEqual([winner.runId]);
      const stored = await harness.db.select({ id: messages.id }).from(messages).where(eq(messages.threadId, threadId));
      expect(stored.map((message) => message.id)).toContain(winner.messageId);
      expect(stored.map((message) => message.id)).not.toContain(loser.messageId);
      expect(started.mock.calls.map(([spec]) => ({ runId: spec.runId, userId: spec.userId }))).toEqual([
        { runId: winner.runId, userId: winner.actor },
      ]);
    } finally {
      await deleteUsersByIds(harness.db, [otherId]);
    }
  });
});

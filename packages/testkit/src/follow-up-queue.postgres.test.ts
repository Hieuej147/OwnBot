import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { backgroundJobKey, ThreadHistoryResponseSchema, type RunScope } from "@ownbot/contracts";
import {
  chatQueue, createBot, createDb, createRun, createThread, deleteUsersByIds, finishRun, getRunForThreadUser,
  jobOutbox, loadMessages, type Db, type Run,
} from "@ownbot/db";
import { createApp } from "@ownbot/server";
import { RunRegistry } from "@ownbot/runner/executor/run-registry.ts";
import { framesOf } from "@ownbot/runner/executor/internal-runtime.ts";
import { createRunWorker } from "@ownbot/runner/services/run-worker.ts";
import { createEchoRuntime } from "./echo-runtime.ts";
import { asUser, seedActor } from "./harness.ts";

describe.skipIf(process.env.VERIFY_DATABASE !== "1")("server chat queue", () => {
  let handle: ReturnType<typeof createDb>;
  let db: Db;
  let app: ReturnType<typeof createApp>;
  let handlers: ReturnType<typeof createRunWorker>["handlers"];
  const actors: string[] = [];

  beforeAll(() => {
    handle = createDb();
    db = handle.db;
    const runtime = framesOf(createEchoRuntime());
    app = createApp({ db, durable: true, runtime });
    handlers = createRunWorker({
      db, runtime, runs: new RunRegistry({ db }),
      host: { start: async () => {}, stop: async () => {}, completion: Promise.resolve() },
    }).handlers;
  });

  afterAll(async () => {
    if (db) await deleteUsersByIds(db, actors);
    await handle?.close();
  });

  async function actor() {
    const userId = await seedActor(db);
    actors.push(userId);
    return userId;
  }

  async function chat(fields: Partial<Parameters<typeof createBot>[1]> = {}) {
    const userId = await actor();
    const bot = await createBot(db, { userId, name: "Builder", runtimeKind: "cli", provider: "claude", ...fields });
    const threadId = (await createThread(db, { userId, botId: bot.id })).id;
    const scope = { userId, threadId };
    const path = `/api/threads/${threadId}`;
    const start = async () => (await createRun(db, { threadId, status: "running" })).id;
    const change = (method: string, target = "", body?: unknown, user = userId) => app.request(path + "/queue" + target, {
      method,
      headers: { ...asUser(user), "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const post = async (text: string, id = crypto.randomUUID()) => {
      const response = await change("POST", "", { messageId: id, text });
      expect(response.status).toBe(202);
      return { id, status: (await response.json()).status as string };
    };
    const pending = async () => ThreadHistoryResponseSchema.parse(
      await (await app.request(path + "/messages", { headers: asUser(userId) })).json(),
    ).queue;
    const rows = () => db.select().from(chatQueue).where(and(eq(chatQueue.userId, userId), eq(chatQueue.threadId, threadId)));
    const key = backgroundJobKey({ name: "chat.queue", payload: scope });
    const job = async () => (await db.select().from(jobOutbox).where(and(eq(jobOutbox.userId, userId), eq(jobOutbox.key, key))))[0];
    const drain = async (revision: number) => handlers["chat.queue"](scope, { userId, key, revision });
    const settle = async (runId: string, to: Run["status"] = "completed") => {
      expect(await finishRun(db, { ...scope, runId, from: ["running"], to, finishedAt: new Date(), events: [] })).toMatchObject({ ok: true });
    };
    return { ...scope, start, change, post, pending, rows, job, drain, settle };
  }

  test("edits, moves and cancels queued messages, then admits one ordered person turn exactly once", async () => {
    const c = await chat({ busyMessageMode: "queue" });
    const run = await c.start();
    const first = await c.post("first");
    const second = await c.post("second");
    const removed = await c.post("remove this");
    expect([first.status, second.status, removed.status]).toEqual(["queued", "queued", "queued"]);
    expect(await c.post("replacement must not overwrite", first.id)).toEqual(first);
    expect((await c.change("PATCH", `/${second.id}`, { text: "edited second" })).status).toBe(200);
    expect((await c.change("POST", `/${second.id}/move-first`)).status).toBe(200);
    expect((await c.change("POST", `/${removed.id}/cancel`)).status).toBe(200);
    expect(await c.pending()).toEqual([
      { id: second.id, text: "edited second", status: "queued", reason: null },
      { id: first.id, text: "first", status: "queued", reason: null },
    ]);
    expect(await c.job()).toBeUndefined();

    await c.settle(run);
    const job = (await c.job())!;
    expect(job.operation).toBe("enqueue");
    await Promise.all([c.drain(job.revision), c.drain(job.revision)]);
    const stored = await loadMessages(db, c);
    expect(stored.map(({ id, content, parentId }) => ({ id, content, parentId }))).toEqual([
      { id: second.id, content: { text: "edited second" }, parentId: null },
      { id: first.id, content: { text: "first" }, parentId: second.id },
    ]);
    const rows = await c.rows();
    const next = rows.find(({ id }) => id === first.id)?.runId;
    expect(next).toBeTruthy();
    expect(next).not.toBe(run);
    expect(await getRunForThreadUser(db, { ...c, runId: next! })).toMatchObject({ initiator: "person", status: "queued" });
    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: first.id, status: "sent", runId: next }),
      expect.objectContaining({ id: second.id, status: "sent", runId: next }),
      expect.objectContaining({ id: removed.id, status: "cancelled", runId: null }),
    ]));
    expect(await c.pending()).toEqual([]);
  });

  test.each([
    { name: "unsupported CLI", fields: { provider: "acp" } as const, reason: "provider_unsupported" },
    { name: "API bot", fields: { runtimeKind: "agui_remote", provider: null, runtimeEndpointUrl: "https://example.test" } as const, reason: null },
    { name: "untaken steer", fields: {}, reason: "steer_failed" },
  ])("$name leaves the message for the next turn", async ({ name, fields, reason }) => {
    const c = await chat(fields);
    const run = await c.start();
    const item = await c.post("later");
    expect(item.status).toBe(name === "untaken steer" ? "steering" : "queued");
    if (reason === "provider_unsupported") {
      expect(await c.pending()).toMatchObject([{ id: item.id, reason }]);
    }
    await c.settle(run, "cancelled");
    expect(await c.pending()).toEqual([{ id: item.id, text: "later", status: "queued", reason }]);

    const busy = await c.start();
    const revision = (await c.job())!.revision;
    await c.drain(revision);
    const waiting = (await c.job())!;
    expect(waiting).toMatchObject({ operation: "enqueue", revision: revision + 1 });
    expect(waiting.availableAt.getTime() - waiting.updatedAt.getTime()).toBe(30_000);
    expect(await c.pending()).toHaveLength(1);
    await c.settle(busy, "failed");
    const reoffered = (await c.job())!;
    expect(reoffered.revision).toBe(waiting.revision + 1);
    expect(reoffered.availableAt.getTime()).toBeLessThan(waiting.availableAt.getTime());
    await c.drain(reoffered.revision);
    expect(await c.rows()).toMatchObject([{ status: "sent" }]);
    expect((await loadMessages(db, c)).map(({ id }) => id)).toEqual([item.id]);
  });

  test("waiting_input leaves the queue held until a continuation settles", async () => {
    const c = await chat({ busyMessageMode: "queue" });
    const run = await c.start();
    const queued = await c.post("wait for the decision");
    await c.settle(run, "waiting_input");
    expect(await c.job()).toBeUndefined();
    expect(await c.pending()).toMatchObject([{ id: queued.id, status: "queued" }]);
    expect(await loadMessages(db, c)).toEqual([]);

    const continuation = await c.start();
    await c.settle(continuation);
    await c.drain((await c.job())!.revision);
    expect(await c.rows()).toMatchObject([{ id: queued.id, status: "sent" }]);
  });

  test("manual steer changes status and locks all actions on non-queued messages", async () => {
    const c = await chat({ busyMessageMode: "queue" });
    await c.start();
    const { id } = await c.post("read this now");
    const manual = await c.change("POST", `/${id}/steer`);
    expect(manual.status).toBe(200);
    expect(await manual.json()).toEqual({ status: "steering" });
    expect(await c.pending()).toMatchObject([{ id, status: "steering", reason: null }]);
    for (const [method, suffix, body] of [
      ["PATCH", "", { text: "new text" }], ["POST", "/cancel"], ["POST", "/move-first"], ["POST", "/steer"],
    ] as const) {
      const response = await c.change(method, `/${id}${suffix}`, body);
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: "message_not_queued" });
    }
  });

  test("idle submission conflicts and foreign or malformed ids are hidden", async () => {
    const c = await chat({ busyMessageMode: "queue" });
    const other = await actor();
    const messageId = crypto.randomUUID();
    const body = { messageId, text: "one" };
    const idle = await c.change("POST", "", body);
    expect(idle.status).toBe(409);
    expect(await idle.json()).toEqual({ error: "thread_idle" });

    const runId = await c.start();
    await c.post(body.text, messageId);
    for (const response of [
      await c.change("POST", "", body, other),
      await c.change("PATCH", `/${messageId}`, { text: "foreign" }, other),
      await c.change("POST", `/${messageId}/cancel`, undefined, other),
      await c.change("POST", "/not-a-uuid/steer"),
    ]) {
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "not_found" });
    }
    const scope: RunScope = { userId: c.userId, threadId: c.threadId, runId };
    await c.settle(scope.runId);
    await c.drain((await c.job())!.revision);
    expect(await c.post("replay after send", messageId)).toEqual({ id: messageId, status: "sent" });
    expect((await loadMessages(db, c))[0]?.content).toEqual({ text: body.text });
  });
});

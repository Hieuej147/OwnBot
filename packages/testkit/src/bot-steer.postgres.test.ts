import { and, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { backgroundJobKey, type BackgroundJob } from "@ownbot/contracts";
import {
  botDeliveries, bots, chatQueue, claimRunLease, events, createBot, createDb, createRun, createThread, deleteUsersByIds, ensureLocalBotInbox,
  jobOutbox, loadMessages, queueBotDelivery, recordEffect, requestRunStop, type Db,
} from "@ownbot/db";
import type { ProviderEvent } from "@ownbot/adapter-kit";
import { createApp } from "@ownbot/server";
import { admitRun } from "@ownbot/runner/executor/admit-run.ts";
import { createCliRuntime } from "@ownbot/runner/executor/cli-runtime.ts";
import { RunRegistry } from "@ownbot/runner/executor/run-registry.ts";
import { framesOf } from "@ownbot/runner/executor/internal-runtime.ts";
import { createRunWorker } from "@ownbot/runner/services/run-worker.ts";
import { createEchoRuntime } from "./echo-runtime.ts";
import { asUser, seedActor } from "./harness.ts";

const enabled = process.env.VERIFY_DATABASE === "1";

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

/** One send from `from` to `to`, as send_message queues it under a leased run of the sender's thread. */
async function send(db: Db, input: { userId: string; from: string; to: string; text: string; expectsReply: boolean }) {
  const source = (await createThread(db, { userId: input.userId, botId: input.from })).id;
  const run = await createRun(db, { threadId: source });
  const scope = { userId: input.userId, threadId: source, runId: run.id };
  const lease = await claimRunLease(db, { ...scope, owner: crypto.randomUUID(), durationMs: 60_000 });
  if (!lease || typeof lease !== "object") throw new Error("Sender lease is missing");
  const argsFingerprint = "d".repeat(64);
  const { effect } = await recordEffect(db, {
    ...scope, botId: input.from, toolCallId: crypto.randomUUID(), tool: "send_message", intent: "write",
    argsFingerprint, decidedAuditId: crypto.randomUUID(), status: "executing",
  });
  const queued = await db.transaction((tx) => queueBotDelivery(tx, {
    lease, effectId: effect.id, argsFingerprint, message: { recipientAgentIds: [input.to], text: input.text, expectsReply: input.expectsReply },
  }));
  if (!queued.ok) throw new Error(queued.reason);
  await requestRunStop(db, scope);
  return queued.receipt.deliveries[0]!.messageId;
}

test.skipIf(!enabled).each(["steer", "queue"] as const)(
  "a teammate notice for a working CLI bot in %s mode", async (mode) => {
    const handle = createDb();
    const db = handle.db;
    const userId = await seedActor(db);
    const sender = await createBot(db, { userId, name: "Lead", runtimeKind: "cli", provider: "claude" });
    const worker = await createBot(db, { userId, name: "Builder", runtimeKind: "cli", provider: "claude" });
    if (mode === "queue") await db.update(bots).set({ busyMessageMode: "queue" }).where(eq(bots.id, worker.id));
    const inbox = (await ensureLocalBotInbox(db, { userId, botId: worker.id }))!.id;
    const steered: string[] = [];
    const working = barrier();
    const release = barrier();
    const runs = new RunRegistry({ db });
    const { handlers } = createRunWorker({
      db, runs, runtime: framesOf(createEchoRuntime()),
      host: { start: async () => {}, stop: async () => {}, completion: Promise.resolve() },
      cliOwner: async (actor) => actor === userId,
      cliRuntime: () => createCliRuntime({
        provider: "claude",
        async start() {
          return {
            async *turn(): AsyncGenerator<ProviderEvent> {
              yield { type: "text", delta: "Building it. " };
              working.resolve();
              await release.promise;
              yield { type: "text", delta: "Built with the new config." };
              yield { type: "done" };
            },
            async steer(text) { steered.push(text); release.resolve(); return true; },
            answerPermission: async () => {}, close: async () => {},
          };
        },
      }),
    });
    const receipt = async (job: BackgroundJob) => {
      const key = backgroundJobKey(job);
      const [row] = await db.select().from(jobOutbox).where(and(eq(jobOutbox.userId, userId), eq(jobOutbox.key, key)));
      if (!row) throw new Error("Missing job");
      return { userId, key, revision: row.revision };
    };
    const delivery = async (deliveryId: string) => (await db.select().from(botDeliveries)
      .where(and(eq(botDeliveries.userId, userId), eq(botDeliveries.id, deliveryId))))[0]!;
    try {
      const request = await send(db, { userId, from: sender.id, to: worker.id, text: "Build the page", expectsReply: true });
      const dispatchRequest = { name: "bot.delivery", payload: { userId, deliveryId: request } } as const;
      await handlers["bot.delivery"](dispatchRequest.payload, await receipt(dispatchRequest));
      const runId = (await delivery(request)).recipientRunId!;
      const run = { name: "run.continue", payload: { userId, threadId: inbox, runId } } as const;
      const running = handlers["run.continue"](run.payload, await receipt(run));
      await working.promise;

      const notice = await send(db, { userId, from: sender.id, to: worker.id, text: "Use the new config", expectsReply: false });
      const dispatchNotice = { name: "bot.delivery", payload: { userId, deliveryId: notice } } as const;
      // The recipient is busy, so the notice waits; the run is told it may take it in.
      await handlers["bot.delivery"](dispatchNotice.payload, await receipt(dispatchNotice));
      expect(await delivery(notice)).toMatchObject({ status: "queued" });
      runs.steer(inbox);
      if (mode === "queue") {
        await new Promise((resolve) => setImmediate(resolve));
        release.resolve();
      }
      await running;

      const messages = (await loadMessages(db, { userId, threadId: inbox })).map(({ role, content }) => ({ role, content }));
      if (mode === "steer") {
        expect(steered).toEqual([JSON.stringify({
          type: "ownbot.bot_message", deliveryId: notice, senderBotId: sender.id, senderName: "Lead", expectsReply: false, text: "Use the new config",
        })]);
        expect(await delivery(notice)).toMatchObject({ status: "admitted", recipientRunId: runId });
        // The stored frame carries what the chat shows live: the text and who sent it from where.
        const frames = await db.select().from(events).where(and(eq(events.threadId, inbox), eq(events.type, "CUSTOM"))).orderBy(events.seq);
        expect(frames.map(({ payload }) => payload)).toEqual([expect.objectContaining({
          name: "ownbot.steered",
          value: { messageId: expect.any(String), deliveryId: notice, text: "Use the new config", botMessage: expect.objectContaining({ senderName: "Lead", sourceThreadId: expect.any(String) }) },
        })]);
        // The notice sits in the turn where the CLI read it, between its two messages.
        expect(messages.slice(-3)).toEqual([
          { role: "assistant", content: expect.objectContaining({ text: "Building it. " }) },
          { role: "user", content: { text: "Use the new config", botMessage: expect.objectContaining({ deliveryId: notice, senderName: "Lead" }) } },
          { role: "assistant", content: expect.objectContaining({ text: "Built with the new config." }) },
        ]);
      } else {
        expect(steered).toEqual([]);
        expect(await delivery(notice)).toMatchObject({ status: "queued" });
        expect(messages.filter(({ role }) => role === "user")).toHaveLength(1);
      }
    } finally {
      await runs.drain();
      await deleteUsersByIds(db, [userId]);
      await handle.close();
    }
  },
);

test.skipIf(!enabled)("a person steers into a running CLI turn and a refused steer runs next", async () => {
  const handle = createDb();
  const db = handle.db;
  const userId = await seedActor(db);
  const otherUserId = await seedActor(db);
  const runtime = framesOf(createEchoRuntime());
  const app = createApp({ db, durable: true, runtime });
  const runs = new RunRegistry({ db });
  const working = barrier();
  const firstOffered = barrier();
  const secondOffered = barrier();
  const release = barrier();
  const offered: string[] = [];
  const worker = createRunWorker({
    db, runs, runtime, listen: handle.listen,
    host: { start: async () => {}, stop: async () => {}, completion: Promise.resolve() },
    cliOwner: async (actor) => actor === userId,
    cliRuntime: () => createCliRuntime({
      provider: "claude",
      async start() {
        return {
          async *turn(): AsyncGenerator<ProviderEvent> {
            yield { type: "text", delta: "Building it. " };
            working.resolve();
            await release.promise;
            yield { type: "text", delta: "Built with the new config." };
            yield { type: "done" };
          },
          async steer(text) {
            offered.push(text);
            if (text === "Use the new config") {
              firstOffered.resolve();
              return true;
            }
            secondOffered.resolve();
            return false;
          },
          answerPermission: async () => {}, close: async () => {},
        };
      },
    }),
  });
  const post = (threadId: string, messageId: string, text: string, actor = userId) =>
    app.request(`/api/threads/${threadId}/queue`, {
      method: "POST", headers: { ...asUser(actor), "content-type": "application/json" },
      body: JSON.stringify({ messageId, text }),
    });
  let running: Promise<unknown> | undefined;
  try {
    await worker.start();
    const bot = await createBot(db, { userId, name: "Builder", runtimeKind: "cli", provider: "claude" });
    const thread = await createThread(db, { userId, botId: bot.id });
    const runId = crypto.randomUUID();
    await admitRun(db, { actorId: userId, bot, thread, runId, resume: null, userMessages: [{ id: crypto.randomUUID(), text: "Build it" }] });
    const scope = { userId, threadId: thread.id, runId };
    const key = backgroundJobKey({ name: "run.continue", payload: scope });
    const [job] = await db.select().from(jobOutbox).where(and(eq(jobOutbox.userId, userId), eq(jobOutbox.key, key)));
    expect(job).toBeDefined();
    running = worker.handlers["run.continue"](scope, { userId, key, revision: job!.revision });
    await working.promise;

    const messageId = crypto.randomUUID();
    const missedId = crypto.randomUUID();
    const foreign = await post(thread.id, messageId, "Foreign message", otherUserId);
    expect(foreign.status).toBe(404);
    expect(await foreign.json()).toEqual({ error: "not_found" });
    for (const text of ["Use the new config", "Replacement text must not overwrite the original"]) {
      const accepted = await post(thread.id, messageId, text);
      expect(accepted.status).toBe(202);
      expect(await accepted.json()).toEqual({ status: "steering" });
    }
    await firstOffered.promise;
    expect((await post(thread.id, missedId, "Use the other config")).status).toBe(202);
    await secondOffered.promise;
    release.resolve();
    await running;

    expect(offered[0]).toBe("Use the new config");
    expect(offered.slice(1).every((text) => text === "Use the other config")).toBe(true);
    const stored = await loadMessages(db, scope);
    expect(stored.slice(-3)).toEqual([
      expect.objectContaining({ role: "assistant", content: expect.objectContaining({ text: "Building it. " }) }),
      expect.objectContaining({ id: messageId, role: "user", content: { text: "Use the new config" } }),
      expect.objectContaining({ role: "assistant", content: expect.objectContaining({ text: "Built with the new config." }) }),
    ]);
    const frames = await db.select().from(events).where(and(eq(events.threadId, thread.id), eq(events.type, "CUSTOM"))).orderBy(events.seq);
    expect(frames.map(({ payload }) => payload)).toContainEqual(expect.objectContaining({
      name: "ownbot.steered", value: { messageId, steerId: messageId, text: "Use the new config" },
    }));
    const steers = await db.select().from(chatQueue).where(and(eq(chatQueue.userId, userId), eq(chatQueue.threadId, thread.id))).orderBy(chatQueue.position);
    expect(steers.map(({ id, status, reason }) => ({ id, status, reason }))).toEqual([
      { id: messageId, status: "steered", reason: null }, { id: missedId, status: "queued", reason: "steer_failed" },
    ]);
    const finished = await post(thread.id, crypto.randomUUID(), "Too late");
    expect(finished.status).toBe(409);
    expect(await finished.json()).toEqual({ error: "thread_idle" });
    expect((await post(thread.id, messageId, "Use the new config")).status).toBe(202);
    const nextScope = { userId, threadId: thread.id };
    const nextKey = backgroundJobKey({ name: "chat.queue", payload: nextScope });
    const [nextJob] = await db.select().from(jobOutbox).where(and(eq(jobOutbox.userId, userId), eq(jobOutbox.key, nextKey)));
    await worker.handlers["chat.queue"](nextScope, { userId, key: nextKey, revision: nextJob!.revision });
    expect((await loadMessages(db, scope)).at(-1)).toMatchObject({ id: missedId, content: { text: "Use the other config" } });
    const [sent] = await db.select().from(chatQueue).where(and(eq(chatQueue.userId, userId), eq(chatQueue.id, missedId)));
    expect(sent).toMatchObject({ status: "sent", runId: expect.not.stringMatching(runId) });
  } finally {
    release.resolve();
    await running?.catch(() => {});
    await worker.stop();
    await deleteUsersByIds(db, [userId, otherUserId]);
    await handle.close();
  }
});

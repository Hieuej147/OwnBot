import { and, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import type { ProviderEvent } from "@ownbot/adapter-kit";
import { CONTEXT_COMPACTED_EVENT, CONTEXT_USAGE_EVENT, CompactThreadResponseSchema, ThreadHistoryResponseSchema, backgroundJobKey } from "@ownbot/contracts";
import {
  appendMessages, createBot, createBotMemory, createDb, createRun, createThread, deleteUsersByIds, getRunForThreadUser,
  getThreadForUser, insertInterrupt, jobOutbox, listContextCompactionMarkers, loadThreadEvents, requestRunStop, transitionRun,
} from "@ownbot/db";
import { admitRun } from "@ownbot/runner/executor/admit-run.ts";
import { createCliRuntime } from "@ownbot/runner/executor/cli-runtime.ts";
import { RunRegistry } from "@ownbot/runner/executor/run-registry.ts";
import { createRunWorker } from "@ownbot/runner/services/run-worker.ts";
import { createApp } from "@ownbot/server";
import { asUser, getMessages, seedActor } from "./harness.ts";

const pgTest = test.skipIf(process.env.VERIFY_DATABASE !== "1");
const compact = (app: ReturnType<typeof createApp>, userId: string, threadId: string) =>
  app.request(`/api/threads/${threadId}/compact`, { method: "POST", headers: asUser(userId) });

pgTest("compact hides missing and foreign threads and refuses running and awaiting-approval threads", async () => {
  const handle = createDb();
  const { db } = handle;
  const userId = await seedActor(db);
  const other = await seedActor(db);
  try {
    const bot = await createBot(db, { userId, name: "Claude chat", provider: "claude" });
    const thread = await createThread(db, { userId, botId: bot.id });
    const app = createApp({ db });
    for (const [actor, id] of [[userId, "malformed"], [userId, crypto.randomUUID()], [other, thread.id]] as const) {
      const result = await compact(app, actor, id);
      expect(result.status).toBe(404);
      expect(await result.json()).toEqual({ error: "not_found" });
    }
    const run = await createRun(db, { threadId: thread.id, status: "running" });
    const busy = await compact(app, userId, thread.id);
    expect(busy.status).toBe(409);
    expect(await busy.json()).toEqual({ error: "thread_busy" });

    const scope = { userId, threadId: thread.id, runId: run.id };
    await appendMessages(db, {
      ...scope, parentId: null, createdAt: new Date(),
      messages: [{ id: "approval-anchor", role: "assistant", runId: run.id, content: { text: "Waiting for approval." } }],
    });
    await transitionRun(db, { ...scope, from: ["running"], to: "waiting_input" });
    await insertInterrupt(db, {
      ...scope, botId: bot.id, anchorMessageId: "approval-anchor", kind: "approval_required",
      reason: "tool_call", toolCallId: "approval-call", effectId: null, expiresAt: new Date(Date.now() + 60_000),
    });
    const waiting = await compact(app, userId, thread.id);
    expect(waiting.status).toBe(409);
    expect(await waiting.json()).toEqual({ error: "thread_busy" });
  } finally {
    await deleteUsersByIds(db, [userId, other]);
    await handle.close();
  }
});

pgTest.each(["manual", "auto", "stopped"] as const)("%s rotation respects the worker lease and persists confirmed replacements", async (trigger) => {
  const handle = createDb();
  const { db } = handle;
  const userId = await seedActor(db);
  const other = await seedActor(db);
  try {
    const bot = await createBot(db, { userId, name: "ACP chat", provider: "opencode" });
    const thread = await createThread(db, { userId, botId: bot.id });
    const scope = { userId, threadId: thread.id };
    const otherBot = await createBot(db, { userId: other, name: "Other ACP chat", provider: "opencode" });
    const otherThread = await createThread(db, { userId: other, botId: otherBot.id });
    await createBotMemory(db, { userId, botId: bot.id, text: "Use metric units", inclusion: "essential" });
    const starts: Array<string | undefined> = [];
    const prompts: Array<{ text: string; sessionId: string; checkpoint: unknown }> = [];
    let allocated = 0;
    let stopOnReplacement: string | undefined;

    const makeWorker = () => createRunWorker({
      db, runs: new RunRegistry({ db }),
      host: { start: async () => {}, stop: async () => {}, completion: Promise.resolve() },
      cliOwner: async (actor) => actor === userId,
      cliRuntime: () => createCliRuntime({
        provider: "opencode",
        async start({ sessionId }) {
          starts.push(sessionId);
          const id = sessionId ?? `rotation-session-${++allocated}`;
          if (stopOnReplacement && id === "rotation-session-2") {
            expect(await requestRunStop(db, { ...scope, runId: stopOnReplacement })).toBe("requested");
          }
          return {
            sessionId: id,
            async *turn({ text }): AsyncGenerator<ProviderEvent> {
              prompts.push({ text, sessionId: id, checkpoint: (await getThreadForUser(db, scope))?.memoryDelivered });
              yield { type: "session", sessionId: id };
              yield { type: "text", delta: "Provider answer" };
              yield { type: "context_usage", usedTokens: id.endsWith("-1") ? 8_500 : 4_000, contextWindow: 10_000 };
              yield { type: "done" };
            },
            async answerPermission() {},
            async close() {},
          };
        },
      }),
    });
    async function play(runId: string, expectedStatus: "completed" | "cancelled" = "completed") {
      const payload = { ...scope, runId };
      const key = backgroundJobKey({ name: "run.continue", payload });
      const [job] = await db.select().from(jobOutbox).where(and(eq(jobOutbox.userId, userId), eq(jobOutbox.key, key)));
      if (!job) throw new Error("Missing queued run job");
      await makeWorker().handlers["run.continue"](payload, { userId, key, revision: job.revision });
      expect(await getRunForThreadUser(db, payload)).toMatchObject({ status: expectedStatus });
    }
    async function chatTurn(text: string) {
      const runId = crypto.randomUUID();
      await admitRun(db, {
        actorId: userId, thread, bot, runId, userMessages: [{ id: crypto.randomUUID(), text }],
      });
      await play(runId);
      return runId;
    }

    const first = await chatTurn("The earlier exchange");
    const app = createApp({ db });
    const before = await getThreadForUser(db, scope);
    expect(before?.memoryDelivered?.memories).toHaveLength(1);
    expect(before?.contextCompaction).toMatchObject({ sessionId: "rotation-session-1", pending: true });
    expect(await listContextCompactionMarkers(db, scope)).toEqual([]);
    let compactedRun: string | undefined;
    if (trigger !== "auto") {
      const response = await compact(app, userId, thread.id);
      expect(response.status).toBe(202);
      const { runId } = CompactThreadResponseSchema.parse(await response.json());
      if (trigger === "stopped") {
        stopOnReplacement = runId;
        await play(runId, "cancelled");
        expect(prompts).toHaveLength(1);
        expect(await getThreadForUser(db, scope)).toMatchObject({
          memoryDelivered: before!.memoryDelivered, contextCompaction: before!.contextCompaction,
        });
        expect(await listContextCompactionMarkers(db, scope)).toEqual([]);
        return;
      }
      compactedRun = runId;
      await play(runId);
      expect(prompts).toHaveLength(1);
      expect(await getThreadForUser(db, scope)).toMatchObject({
        memoryDelivered: null, resetSeq: before!.resetSeq,
        contextCompaction: { sessionId: "rotation-session-2", usage: null, handoff: true },
      });
    }
    const second = await chatTurn("Continue the earlier exchange");
    expect(starts).toEqual(trigger === "manual" ? [undefined, undefined, "rotation-session-2"] : [undefined, undefined]);
    expect(prompts[1]).toMatchObject({ sessionId: "rotation-session-2", checkpoint: null });
    expect(prompts[1]!.text).toContain("Use metric units");
    expect(prompts[1]!.text).toContain("Previous conversation excerpts");
    expect(prompts[1]!.text).toContain("The earlier exchange");
    expect(await getThreadForUser(db, scope)).toMatchObject({
      resetSeq: before!.resetSeq, memoryDelivered: before!.memoryDelivered,
      contextCompaction: { sessionId: "rotation-session-2", handoff: false, pending: false },
    });

    const logged = await loadThreadEvents(db, scope);
    const eventName = ({ payload }: (typeof logged)[number]) => (payload as { name?: string } | null)?.name;
    const usage = logged.filter((row) => eventName(row) === CONTEXT_USAGE_EVENT);
    expect(usage.map(({ runId }) => runId)).toEqual([first, second]);
    expect(usage[1]!.seq).toBeLessThan(logged.at(-1)!.seq);
    const marker = logged.filter((row) => eventName(row) === CONTEXT_COMPACTED_EVENT);
    expect(marker).toEqual([expect.objectContaining({ runId: compactedRun ?? second })]);
    const restarted = createApp({ db });
    const history = ThreadHistoryResponseSchema.parse(await (await getMessages(restarted, scope)).json());
    expect(history.contextCompaction).toMatchObject({
      usage: { usedTokens: 4_000, contextWindow: 10_000 },
      markers: [{ seq: marker[0]!.seq, trigger, beforeTokens: 8_500 }],
    });
    expect(JSON.stringify(history)).not.toContain("rotation-session");
    expect(await listContextCompactionMarkers(db, { ...scope, userId: other })).toEqual([]);
    expect((await getMessages(restarted, { ...scope, userId: other })).status).toBe(404);
    expect((await getThreadForUser(db, { userId: other, threadId: otherThread.id }))?.contextCompaction).toBeNull();
  } finally {
    await deleteUsersByIds(db, [userId, other]);
    await handle.close();
  }
});

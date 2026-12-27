import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { type DatabaseHandle, type Bot, type Thread, ThreadBusyError, beginRun, createDb, createRun, createThread, deleteUsersByIds, getRunForThreadUser, getThreadForUser, isCurrentBackgroundJob, jobOutbox, loadExecutionIntent, loadMessages, loadThreadEvents, runs } from "@ownbot/db";
import { admitRun } from "@ownbot/runner/executor/admit-run.ts";
import type { ExecuteRunInput } from "@ownbot/runner/executor/run-executor.ts";
import { seedBot, seedDevUser } from "@ownbot/db/test-seed";

describe.skipIf(process.env.VERIFY_DATABASE !== "1")("durable execution admission", () => {
  let handle: DatabaseHandle;
  let userId: string;
  let bot: Bot;
  let thread: Thread;
  beforeEach(async () => {
    handle = createDb(); userId = crypto.randomUUID();
    await seedDevUser(handle.db, { id: userId, email: `${userId}@example.com` });
    bot = await seedBot(handle.db, { userId });
    thread = await createThread(handle.db, { userId, botId: bot.id });
  });
  afterEach(async () => { await deleteUsersByIds(handle.db, [userId]); await handle.close(); });
  const scope = (runId: string) => ({ userId, threadId: thread.id, runId });
  const input = (): ExecuteRunInput => ({ actorId: userId, bot, thread, runId: crypto.randomUUID(), userMessages: [{ id: crypto.randomUUID(), text: "A durable turn" }] });

  test("commits the queued run, user turn, start event, snapshot and outbox before any worker exists", async () => {
    const request = input();
    await admitRun(handle.db, request);
    expect(await getRunForThreadUser(handle.db, scope(request.runId))).toMatchObject({ status: "queued", leaseOwner: null });
    expect(await loadMessages(handle.db, scope(request.runId))).toMatchObject([{ id: request.userMessages[0]!.id, role: "user" }]);
    const events = await loadThreadEvents(handle.db, scope(request.runId));
    expect(events.map((event) => event.type)).toEqual(["RUN_STARTED", "ownbot.message.linked"]);
    expect(events[0]!.payload).toMatchObject({ input: { messages: [{ role: "user", content: "A durable turn" }] } });
    expect(await loadExecutionIntent(handle.db, scope(request.runId))).toMatchObject({ version: 1, admitted: true, userMessages: request.userMessages, bot: { instructions: bot.instructions, reasoningDisplay: bot.reasoningDisplay } });
    const [job] = await handle.db.select().from(jobOutbox).where(eq(jobOutbox.userId, userId));
    expect(await isCurrentBackgroundJob(handle.db, { userId, key: job!.key, revision: job!.revision })).toBe(true);
    expect(await getThreadForUser(handle.db, scope(request.runId))).toMatchObject({ headMessageId: request.userMessages[0]!.id, title: "A durable turn" });
  });

  test("commits an interactive intent without staging a Graphile delivery", async () => {
    const request = input();
    expect(await admitRun(handle.db, request, { interactive: true })).toBe(true);
    expect(await getRunForThreadUser(handle.db, scope(request.runId))).toMatchObject({ status: "queued", directDispatch: true });
    expect(await loadExecutionIntent(handle.db, scope(request.runId))).toMatchObject({ admitted: true });
    expect(await handle.db.select().from(jobOutbox).where(eq(jobOutbox.userId, userId))).toEqual([]);
  });

  test("a later admission cannot append a turn into a queued or running chat", async () => {
    const first = input(); await admitRun(handle.db, first);
    await expect(admitRun(handle.db, input())).rejects.toBeInstanceOf(ThreadBusyError);
    expect(await loadMessages(handle.db, scope(first.runId))).toHaveLength(1);
    expect(await loadThreadEvents(handle.db, scope(first.runId))).toHaveLength(2);
  });

  test("concurrent admissions commit exactly one turn, execution intent and job for a thread", async () => {
    const requests = [input(), input()];
    const results = await Promise.allSettled(requests.map((request) => admitRun(handle.db, request)));
    const winner = results.findIndex((result) => result.status === "fulfilled");
    expect(winner).toBeGreaterThanOrEqual(0);
    const winningRun = requests[winner]!;
    const losingRun = requests[1 - winner]!;
    expect(results[1 - winner]).toMatchObject({ status: "rejected", reason: expect.any(ThreadBusyError) });

    expect(await loadMessages(handle.db, scope(winningRun.runId))).toMatchObject([{ id: winningRun.userMessages[0]!.id }]);
    expect((await loadThreadEvents(handle.db, scope(winningRun.runId))).map((event) => event.runId)).toEqual([winningRun.runId, winningRun.runId]);
    expect(await loadExecutionIntent(handle.db, scope(winningRun.runId))).toMatchObject({ admitted: true });
    expect(await getRunForThreadUser(handle.db, scope(losingRun.runId))).toBeUndefined();
    expect(await handle.db.select({ job: jobOutbox.job }).from(jobOutbox).where(eq(jobOutbox.userId, userId))).toEqual([
      { job: { name: "run.continue", payload: scope(winningRun.runId) } },
    ]);
  });

  test("a failed admission callback rolls back its run and every dependent write", async () => {
    const runId = crypto.randomUUID();
    await expect(beginRun(handle.db, {
      ...scope(runId), resume: null, fingerprint: () => null,
      admission: async (tx) => {
        await tx.update(runs).set({ stopRequestedAt: new Date() }).where(and(eq(runs.threadId, thread.id), eq(runs.id, runId)));
        throw new Error("Admission failed");
      },
    })).rejects.toThrow("Admission failed");
    expect(await getRunForThreadUser(handle.db, scope(runId))).toBeUndefined();
    expect(await handle.db.select().from(jobOutbox).where(eq(jobOutbox.userId, userId))).toHaveLength(0);
  });

  test("foreign users cannot admit or read an execution snapshot", async () => {
    const request = input(); await admitRun(handle.db, request);
    const foreign = crypto.randomUUID();
    expect(await loadExecutionIntent(handle.db, { ...scope(request.runId), userId: foreign })).toBeUndefined();
    await expect(admitRun(handle.db, { ...input(), actorId: foreign })).rejects.toThrow();
    expect(await loadMessages(handle.db, scope(request.runId))).toHaveLength(1);
  });

  test("deduplicates accepted user ids against the stored thread", async () => {
    const request = input(); await admitRun(handle.db, request);
    await handle.db.update(runs).set({ status: "completed" }).where(and(eq(runs.threadId, thread.id), eq(runs.id, request.runId)));
    const followup = { ...input(), userMessages: request.userMessages };
    await admitRun(handle.db, followup);
    expect(await loadExecutionIntent(handle.db, scope(followup.runId))).toMatchObject({ userMessages: [] });
    const events = await loadThreadEvents(handle.db, scope(followup.runId));
    expect(events.filter((event) => event.runId === followup.runId)).toHaveLength(1);
  });

  test("the same client run id can be admitted to two owned threads without replacing a job", async () => {
    const request = input(); await admitRun(handle.db, request);
    const other = await createThread(handle.db, { userId, botId: bot.id });
    await admitRun(handle.db, { ...request, thread: other });
    const jobs = await handle.db.select().from(jobOutbox).where(eq(jobOutbox.userId, userId));
    expect(new Set(jobs.map((job) => job.key)).size).toBe(2);
  });

  test("refuses admission while a routine is running without moving its head", async () => {
    await createRun(handle.db, { threadId: thread.id, initiator: "routine", status: "running" });
    await expect(admitRun(handle.db, input())).rejects.toBeInstanceOf(ThreadBusyError);
    expect(await getThreadForUser(handle.db, { userId, threadId: thread.id })).toMatchObject({ headMessageId: null });
  });
});

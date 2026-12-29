import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { type ScratchDatabase, createScratchDatabase, migrationsFolder } from "@ownbot/db/migration-test-db";
import { insertInterrupt, jobOutbox, loadMessages, markRunExecutionStarted, renderRunDispatchMetrics, retireBackgroundJob, runInterrupts, settleQueuedRunStop } from "@ownbot/db";
import { recoverWorkerLeases } from "@ownbot/runner/executor/lease-recovery.ts";
import { admitRun, executionSnapshot } from "@ownbot/runner/executor/admit-run.ts";
import { EventType, type BaseEvent } from "@ag-ui/core";
import { type RunLease, type RunScope, defaultPolicy } from "@ownbot/contracts";
import { type DatabaseHandle, RunLeaseLostError, RunStopRequestedError, appendMessages, appendRunBatch, claimRunLease, createDb, createRun, createThread, deleteUsersByIds, externalEffects, finishRun, getThreadForUser, heartbeatRunLease, isCurrentBackgroundJob, loadThreadEvents, readRunLease, recordEffect, recoverExpiredRunLeases, requestRunStop, runs, stageBackgroundJob, transitionRun } from "@ownbot/db";
import { createActionGateway, createRunLeaseGuard } from "@ownbot/runner/gateway/gateway.ts";
import { createDbEffectLedger } from "@ownbot/runner/tools/governed.ts";
import { startClaimedRun } from "@ownbot/runner/executor/run-executor.ts";
import { RunRegistry } from "@ownbot/runner/executor/run-registry.ts";
import { createRunWorker } from "@ownbot/runner/services/run-worker.ts";
import { seedBot, seedDevUser } from "@ownbot/db/test-seed";

describe.skipIf(process.env.VERIFY_DATABASE !== "1")("durable run leases and stop (Postgres)", () => {
  let handle: DatabaseHandle;
  let scratch: ScratchDatabase;
  let scope: RunScope;
  let botId: string;
  const batch = { pending: [], project: () => [] };
  beforeAll(async () => { scratch = await createScratchDatabase(); await migrate(scratch.handle.db, { migrationsFolder }); });
  afterAll(async () => { await scratch?.drop(); });
  beforeEach(async () => {
    handle = createDb(scratch.url);
    const userId = crypto.randomUUID();
    await seedDevUser(handle.db, { id: userId, email: `${userId}@example.com` });
    const bot = await seedBot(handle.db, { userId });
    botId = bot.id;
    const thread = await createThread(handle.db, { userId, botId: bot.id });
    const run = await createRun(handle.db, { threadId: thread.id, status: "queued" });
    scope = { userId, threadId: thread.id, runId: run.id };
    await handle.db.update(runs).set({ executionIntent: executionSnapshot({ actorId: userId, bot, thread, runId: run.id, userMessages: [] }, null, { resumed: [], remote: [] }) })
      .where(and(eq(runs.threadId, scope.threadId), eq(runs.id, scope.runId)));
  });
  afterEach(async () => { await deleteUsersByIds(handle.db, [scope.userId]); await handle.close(); });
  const claim = (owner = crypto.randomUUID(), target = scope) => claimRunLease(handle.db, { ...target, owner, durationMs: 60_000 });
  async function lease(): Promise<RunLease> {
    const value = await claim();
    if (!value || typeof value === "string") throw new Error("Expected a lease");
    return value;
  }
  const readRun = async () => (await handle.db.select().from(runs).where(and(eq(runs.threadId, scope.threadId), eq(runs.id, scope.runId))))[0]!;
  const start = (token?: RunLease) => appendRunBatch(handle.db, { ...scope, lease: token, project: () => [], pending: [{ runId: scope.runId, type: "RUN_STARTED", payload: { type: "RUN_STARTED", threadId: scope.threadId, runId: scope.runId } }] });

  test("the business claim rejects a replaced receipt and an old worker cannot retire its replacement", async () => {
    const job = { name: "run.continue" as const, payload: scope };
    const old = await stageBackgroundJob(handle.db, { job, availableAt: new Date() });
    const current = await stageBackgroundJob(handle.db, { job, availableAt: new Date() });
    expect(await claimRunLease(handle.db, { ...scope, owner: crypto.randomUUID(), durationMs: 60_000, receipt: old })).toBeUndefined();
    expect(await retireBackgroundJob(handle.db, old)).toBe(false);
    expect(await isCurrentBackgroundJob(handle.db, current)).toBe(true);
    expect(await claimRunLease(handle.db, { ...scope, owner: crypto.randomUUID(), durationMs: 60_000, receipt: current })).toMatchObject({ ...scope, fence: 1 });
  });

  test("the per-user routine cap is atomic across competing thread claims", async () => {
    const scopes: RunScope[] = [];
    for (let i = 0; i < 5; i++) {
      const thread = await createThread(handle.db, { userId: scope.userId, botId });
      const run = await createRun(handle.db, { threadId: thread.id, initiator: "routine" });
      scopes.push({ userId: scope.userId, threadId: thread.id, runId: run.id });
    }
    const results = await Promise.all(scopes.map((target) => claim(crypto.randomUUID(), target)));
    expect(results.filter((value) => typeof value === "object")).toHaveLength(4);
    expect(results.filter((value) => value === "busy")).toHaveLength(1);
  });

  test.each(["runtime handoff", "completion", "lease expiry"] as const)("two workers sharing a host wait to claim startup memory until %s", async (release) => {
    const db = handle.db;
    const otherWorker = createDb(scratch.url);
    try {
      const thread = await createThread(db, { userId: scope.userId, botId });
      const run = await createRun(db, { threadId: thread.id, status: "queued" });
      const targets = [scope, { userId: scope.userId, threadId: thread.id, runId: run.id }];
      const receipts = await Promise.all(targets.map((target) => stageBackgroundJob(db, {
        job: { name: "run.continue", payload: target }, availableAt: new Date(),
      })));
      const memory = { hostAvailableBytes: 150 * 1024 ** 2, workerAvailableBytes: 150 * 1024 ** 2, heapAvailableBytes: 150 * 1024 ** 2 };
      const startup = { hostId: crypto.randomUUID(), sample: () => memory };
      const results = await Promise.all(targets.map((target, index) => claimRunLease(index ? otherWorker.db : db, {
        ...target, owner: crypto.randomUUID(), durationMs: 60_000, startup, receipt: receipts[index]!,
      })));
      expect(results.filter((value) => typeof value === "object")).toHaveLength(1);
      expect(results.filter((value) => value === "busy")).toHaveLength(1);
      const held = results.find((value): value is RunLease => typeof value === "object")!;
      const waitingIndex = results.indexOf("busy");
      const waiting = receipts[waitingIndex]!;
      expect(await isCurrentBackgroundJob(db, waiting)).toBe(false);
      const nextOffer = async () => (await db.select().from(jobOutbox)
        .where(and(eq(jobOutbox.userId, waiting.userId), eq(jobOutbox.key, waiting.key))))[0]!;
      const retry = async () => claimRunLease(otherWorker.db, {
        ...targets[waitingIndex]!, owner: crypto.randomUUID(), durationMs: 60_000, startup,
        receipt: { ...waiting, revision: (await nextOffer()).revision },
      });
      await expect(markRunExecutionStarted(db, { ...held, fence: held.fence + 1 })).rejects.toThrow(RunLeaseLostError);
      expect(await retry()).toBe("busy");
      if (release === "runtime handoff") {
        await markRunExecutionStarted(db, held);
        const [active] = await db.select({ status: runs.status, started: runs.executionStartedAt }).from(runs)
          .where(and(eq(runs.threadId, held.threadId), eq(runs.id, held.runId)));
        expect(active?.status).toBe("running");
        expect(active?.started).toBeInstanceOf(Date);
      } else if (release === "completion") {
        expect(await finishRun(db, {
          ...held, from: ["running"], to: "completed", finishedAt: new Date(), events: [], batch: { ...batch, lease: held },
        })).toMatchObject({ ok: true });
      } else {
        await db.update(runs).set({ leaseUntil: new Date(0) }).where(and(eq(runs.threadId, held.threadId), eq(runs.id, held.runId)));
      }
      expect(await retry()).toMatchObject({ fence: 1 });
    } finally { await otherWorker.close(); }
  });

  test("the worker recovers an interactive turn when startup memory is released", async () => {
    const db = handle.db;
    const startup = { hostId: crypto.randomUUID(), sample: () => ({
      hostAvailableBytes: 150 * 1024 ** 2, workerAvailableBytes: 150 * 1024 ** 2, heapAvailableBytes: 150 * 1024 ** 2,
    }) };
    const held = await claimRunLease(db, { ...scope, owner: crypto.randomUUID(), durationMs: 60_000, startup });
    if (!held || typeof held === "string") throw new Error("Expected a claimed startup");
    const bot = await seedBot(db, { userId: scope.userId });
    const thread = await createThread(db, { userId: scope.userId, botId });
    const waiting = { userId: scope.userId, threadId: thread.id, runId: crypto.randomUUID() };
    expect(await admitRun(db, { actorId: waiting.userId, bot, thread, runId: waiting.runId,
      userMessages: [{ id: crypto.randomUUID(), text: "Waiting for memory" }],
    }, { interactive: true })).toBe(true);
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const registry = new RunRegistry({ db });
    const worker = createRunWorker({
      db, runs: registry, host: { async start() {}, async stop() {}, completion: Promise.resolve() },
      runtime: { async run(_input, sink) {
        markStarted();
        await sink({ type: EventType.RUN_FINISHED, threadId: thread.id, runId: waiting.runId });
      } },
    }, startup);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      await worker.start();
      await worker.wakeRun(waiting);
      const status = async () => (await db.select({ status: runs.status }).from(runs)
        .where(and(eq(runs.threadId, waiting.threadId), eq(runs.id, waiting.runId))))[0]?.status;
      expect(await status()).toBe("queued");
      await markRunExecutionStarted(db, held);
      await vi.advanceTimersByTimeAsync(5_000);
      await started;
      await registry.drain();
      expect(await status()).toBe("completed");
    } finally {
      await worker.stop(true);
      vi.useRealTimers();
    }
  });

  test("settlement offers continuations waiting on its thread and leaves other threads and users alone", async () => {
    const db = handle.db;
    const other = crypto.randomUUID();
    await seedDevUser(db, { id: other, email: `${other}@example.com` });
    try {
      const otherBot = await seedBot(db, { userId: other });
      const sameUserThread = await createThread(db, { userId: scope.userId, botId });
      const otherUserThread = await createThread(db, { userId: other, botId: otherBot.id });
      const waiting = await Promise.all([scope, { userId: scope.userId, threadId: sameUserThread.id }, { userId: other, threadId: otherUserThread.id }].map(async (target) => {
        const active = await createRun(db, { threadId: target.threadId, status: "running" });
        const queued = target.threadId === scope.threadId ? scope : { ...target, runId: (await createRun(db, { threadId: target.threadId })).id };
        const receipt = await stageBackgroundJob(db, { job: { name: "run.continue", payload: queued }, availableAt: new Date() });
        expect(await claimRunLease(db, { ...queued, owner: crypto.randomUUID(), durationMs: 60_000, receipt })).toBe("busy");
        const read = async () => (await db.select().from(jobOutbox)
          .where(and(eq(jobOutbox.userId, queued.userId), eq(jobOutbox.key, receipt.key))))[0]!;
        return { active, receipt, read, deferred: await read() };
      }));

      const [own, otherThread, otherUser] = waiting;
      expect(await finishRun(db, {
        ...scope, runId: own!.active.id, from: ["running"], to: "completed", finishedAt: new Date(), events: [],
      })).toMatchObject({ ok: true });
      const ready = await own!.read();
      expect(ready.revision).toBe(own!.receipt.revision + 2);
      expect(ready.availableAt).toEqual(ready.updatedAt);
      expect(await otherThread!.read()).toEqual(otherThread!.deferred);
      expect(await otherUser!.read()).toEqual(otherUser!.deferred);
    } finally { await deleteUsersByIds(db, [other]); }
  });

  test.each([
    "finishing the active routine",
    "stopping the queued routine",
  ] as const)("the global routine cap is atomic across users and %s offers the waiting job", async (release) => {
    const other = crypto.randomUUID();
    await seedDevUser(handle.db, { id: other, email: `${other}@example.com` });
    try {
      const targets: RunScope[] = [];
      for (const userId of [scope.userId, other]) {
        const bot = await seedBot(handle.db, { userId });
        const thread = await createThread(handle.db, { userId, botId: bot.id });
        const run = await createRun(handle.db, { threadId: thread.id, initiator: "routine" });
        targets.push({ userId, threadId: thread.id, runId: run.id });
      }
      const receipts = await Promise.all(targets.map((target) =>
        stageBackgroundJob(handle.db, { job: { name: "run.continue", payload: target }, availableAt: new Date() })));
      const refusals = () => Number(/^ownbot_admission_host_routine_limit_refusals_total (\d+)$/m.exec(renderRunDispatchMetrics())?.[1]);
      const before = refusals();
      const results = await Promise.all(targets.map((target, index) => claimRunLease(handle.db, {
        ...target, owner: crypto.randomUUID(), durationMs: 60_000, maxConcurrent: 1, receipt: receipts[index]!,
      })));
      expect(results.filter((value) => typeof value === "object")).toHaveLength(1);
      expect(results.filter((value) => value === "busy")).toHaveLength(1);
      expect(refusals()).toBe(before + 1);
      const active = results.find((value): value is RunLease => typeof value === "object")!;
      const waitingIndex = results.indexOf("busy");
      const waiting = receipts[waitingIndex]!;
      const read = async () => (await handle.db.select().from(jobOutbox)
        .where(and(eq(jobOutbox.userId, waiting.userId), eq(jobOutbox.key, waiting.key))))[0]!;
      const deferred = await read();
      expect(deferred.revision).toBe(waiting.revision + 1);
      if (release === "finishing the active routine") {
        expect(await finishRun(handle.db, {
          ...active, from: ["running"], to: "completed", finishedAt: new Date(), events: [], batch: { ...batch, lease: active },
        })).toMatchObject({ ok: true });
      } else {
        expect(await requestRunStop(handle.db, targets[waitingIndex]!)).toBe("requested");
      }
      const ready = await read();
      expect(ready.revision).toBe(deferred.revision + 1);
      expect(ready.availableAt).toEqual(ready.updatedAt);
    } finally { await deleteUsersByIds(handle.db, [other]); }
  });

  test("Stop before claim writes one cancelled terminal and never grants a lease", async () => {
    await requestRunStop(handle.db, scope);
    expect(await claim()).toBe("stopping");
    expect(await settleQueuedRunStop(handle.db, scope)).toBe(true);
    expect(await settleQueuedRunStop(handle.db, scope)).toBe(false);
    expect(await claim()).toBe("finished");
    expect((await loadThreadEvents(handle.db, scope)).map((row) => row.type)).toEqual(["RUN_STARTED", "RUN_ERROR"]);
  });

  test("a queued stop waits for the active run to finish without polling every second", async () => {
    const db = handle.db;
    const active = await createRun(db, { threadId: scope.threadId, status: "running" });
    const receipt = await stageBackgroundJob(db, { job: { name: "run.continue", payload: scope }, availableAt: new Date() });
    const read = async () => (await db.select().from(jobOutbox)
      .where(and(eq(jobOutbox.userId, scope.userId), eq(jobOutbox.key, receipt.key))))[0]!;
    expect(await requestRunStop(db, scope)).toBe("requested");
    expect(await settleQueuedRunStop(db, scope, receipt)).toBe(false);
    const waiting = await read();
    expect(waiting.revision).toBe(receipt.revision + 1);
    expect(waiting.availableAt.getTime() - waiting.updatedAt.getTime()).toBe(30_000);

    expect(await finishRun(db, {
      ...scope, runId: active.id, from: ["running"], to: "completed", finishedAt: new Date(), events: [],
    })).toMatchObject({ ok: true });
    const ready = await read();
    expect(ready.revision).toBe(waiting.revision + 1);
    expect(ready.availableAt).toEqual(ready.updatedAt);
    expect(await settleQueuedRunStop(db, scope, { ...receipt, revision: ready.revision })).toBe(true);
  });

  test("a queued claim lazily expires old thread interrupts before checking availability", async () => {
    const original = await createRun(handle.db, { threadId: scope.threadId, status: "running" });
    const anchor = crypto.randomUUID();
    await appendMessages(handle.db, { ...scope, parentId: null, createdAt: new Date(), messages: [{ id: anchor, role: "assistant", content: { text: "Waiting" } }] });
    await transitionRun(handle.db, { threadId: scope.threadId, runId: original.id, from: ["running"], to: "waiting_input" });
    const interrupt = await insertInterrupt(handle.db, { ...scope, botId, runId: original.id, kind: "question", reason: "question", toolCallId: null, anchorMessageId: anchor, effectId: null, expiresAt: new Date(0) });
    expect(await claim()).toMatchObject({ ...scope, fence: 1 });
    expect(await handle.db.select({ status: runInterrupts.status }).from(runInterrupts).where(and(eq(runInterrupts.userId, scope.userId), eq(runInterrupts.id, interrupt.id)))).toEqual([{ status: "expired" }]);
  });

  test("worker recovery closes persisted reasoning and updates its message projection", async () => {
    const token = await lease();
    const bot = await seedBot(handle.db, { userId: scope.userId });
    const thread = await getThreadForUser(handle.db, scope);
    const registry = new RunRegistry({ db: handle.db });
    let release!: () => void;
    const resume = new Promise<void>((resolve) => { release = resolve; });
    let persisted!: () => void;
    const checkpoint = new Promise<void>((resolve) => { persisted = resolve; });
    const listener = await handle.listen("ownbot_events", () => {
      void loadThreadEvents(handle.db, scope).then((events) => {
        if (events.some((event) => event.type === "REASONING_MESSAGE_CONTENT")) persisted();
      });
    });
    try {
      const done = startClaimedRun({ db: handle.db, runs: registry, lease: token,
        eventPipeline: { checkpointMs: 25, batchMaxBytes: 65_536, batchMaxFrames: 512 },
        runtime: { async run(_, push) {
          for (const frame of [
            { type: "REASONING_START", messageId: "recover-reasoning" },
            { type: "REASONING_MESSAGE_START", messageId: "recover-reasoning", role: "reasoning" },
            { type: "REASONING_MESSAGE_CONTENT", messageId: "recover-reasoning", delta: "Partial thought" },
          ]) await push(frame as BaseEvent);
          await resume;
          throw new RunLeaseLostError();
        } },
      }, { actorId: scope.userId, bot, thread: thread!, runId: scope.runId, userMessages: [] });
      await checkpoint;
      await handle.db.update(runs).set({ leaseUntil: new Date(0) }).where(and(eq(runs.threadId, scope.threadId), eq(runs.id, scope.runId)));
      release(); await done;
      expect(await recoverWorkerLeases(handle.db, scope.userId)).toEqual({ requeued: 0, settled: 1 });
      const rows = await loadMessages(handle.db, scope);
      expect(rows.find((row) => row.role === "reasoning")?.content).toMatchObject({ text: "Partial thought", interrupted: true });
      const logged = await loadThreadEvents(handle.db, scope);
      expect(logged.slice(-3).map((event) => event.type)).toEqual(["REASONING_MESSAGE_END", "REASONING_END", "RUN_ERROR"]);
      expect(await recoverWorkerLeases(handle.db, scope.userId)).toEqual({ requeued: 0, settled: 0 });
    } finally { release(); await registry.drain(); await listener.unlisten(); }
  });

  test("two workers competing for one queued run receive only one lease", async () => {
    const results = await Promise.all([claim(), claim()]);
    expect(results.filter((result) => typeof result === "object")).toHaveLength(1);
    expect(results.filter((result) => result === "busy")).toHaveLength(1);
    expect(await readRun()).toMatchObject({ status: "running", leaseFence: 1, leaseHeartbeatAt: expect.any(Date) });
  });

  test("a queued run cannot pass an earlier run or a running run in its thread", async () => {
    const later = await createRun(handle.db, { threadId: scope.threadId, status: "queued" });
    const laterScope = { ...scope, runId: later.id };
    expect(await claim(crypto.randomUUID(), laterScope)).toBe("busy");
    const token = await lease();
    expect(await claim(crypto.randomUUID(), laterScope)).toBe("busy");
    await finishRun(handle.db, { ...scope, from: ["running"], to: "completed", finishedAt: new Date(), events: [], batch: { ...batch, lease: token } });
    expect(await claim(crypto.randomUUID(), laterScope)).toMatchObject({ ...laterScope, fence: 1 });
  });

  test("a foreign, unknown or malformed scope never claims or stops a run", async () => {
    const foreign = { ...scope, userId: crypto.randomUUID() };
    for (const target of [foreign, { ...scope, threadId: crypto.randomUUID() }, { ...scope, runId: crypto.randomUUID() }, { ...scope, runId: "invalid" }]) {
      expect(await claim(crypto.randomUUID(), target)).toBeUndefined();
      expect(await requestRunStop(handle.db, target)).toBeUndefined();
    }
    expect(await readRun()).toMatchObject({ status: "queued", leaseFence: 0, stopRequestedAt: null });
  });

  test("an owner or fence mismatch and an unfenced legacy writer cannot append events", async () => {
    const token = await lease();
    expect(await start({ ...token, owner: crypto.randomUUID() })).toEqual({ ok: false, current: null });
    expect(await start({ ...token, fence: token.fence + 1 })).toEqual({ ok: false, current: null });
    expect(await start()).toEqual({ ok: false, current: null });
    expect(await loadThreadEvents(handle.db, scope)).toEqual([]);
    expect(await start(token)).toMatchObject({ ok: true });
    expect((await loadThreadEvents(handle.db, scope)).map((row) => row.type)).toEqual(["RUN_STARTED"]);
  });

  test("expiry fences late messages, checkpoints and terminals, and a heartbeat cannot revive it", async () => {
    const token = await lease();
    await handle.db.update(runs).set({ leaseUntil: new Date(0) }).where(and(eq(runs.threadId, scope.threadId), eq(runs.id, scope.runId)));
    expect(await readRunLease(handle.db, token)).toBeUndefined();
    expect(await heartbeatRunLease(handle.db, token, 60_000)).toBeUndefined();
    expect(await start(token)).toEqual({ ok: false, current: null });
    await expect(appendMessages(handle.db, { ...scope, parentId: null, createdAt: new Date(), messages: [{ id: crypto.randomUUID(), role: "assistant", content: { text: "late" } }], events: () => [], batch: { ...batch, runId: scope.runId, lease: token } })).rejects.toMatchObject({ name: "RunNotRunningError" });
    expect(await finishRun(handle.db, { ...scope, from: ["running"], to: "completed", finishedAt: new Date(), events: [], batch: { ...batch, lease: token } })).toEqual({ ok: false, current: null });
    expect(await loadThreadEvents(handle.db, scope)).toEqual([]);
    expect(await claim()).toBe("busy");
    expect(await readRun()).toMatchObject({ status: "running", leaseFence: token.fence });
  });

  test("stop is durable and idempotent, and reaches the owning worker through its heartbeat", async () => {
    const token = await lease();
    const leaseUntil = (await readRun()).leaseUntil;
    expect(await readRunLease(handle.db, token)).toEqual({ stopRequested: false });
    expect(await readRunLease(handle.db, { ...token, fence: token.fence + 1 })).toBeUndefined();
    const effect = await recordEffect(handle.db, { ...scope, botId, toolCallId: "in-flight", tool: "probe", intent: "write", argsFingerprint: "a".repeat(64), status: "executing", decidedAuditId: crypto.randomUUID() });
    expect(await requestRunStop(handle.db, scope)).toBe("requested");
    const requested = (await readRun()).stopRequestedAt;
    expect(requested).toBeInstanceOf(Date);
    expect(await requestRunStop(handle.db, scope)).toBe("requested");
    expect((await readRun()).stopRequestedAt).toEqual(requested);
    expect(await readRunLease(handle.db, token)).toEqual({ stopRequested: true });
    expect((await readRun()).leaseUntil).toEqual(leaseUntil);
    expect(await heartbeatRunLease(handle.db, token, 60_000)).toEqual({ stopRequested: true });
    expect(await finishRun(handle.db, { ...scope, from: ["running"], to: "cancelled", finishedAt: new Date(), events: [], batch: { ...batch, lease: token } })).toMatchObject({ ok: true });
    expect(await readRun()).toMatchObject({ status: "cancelled", leaseOwner: null, leaseUntil: null, leaseFence: token.fence });
    expect(await handle.db.select({ status: externalEffects.status }).from(externalEffects).where(and(eq(externalEffects.userId, scope.userId), eq(externalEffects.threadId, scope.threadId), eq(externalEffects.id, effect.effect.id)))).toEqual([{ status: "uncertain" }]);
    expect(await requestRunStop(handle.db, scope)).toBe("finished");
  });

  test("a stop requested before dispatch prevents claiming a runtime lease", async () => {
    expect(await requestRunStop(handle.db, scope)).toBe("requested");
    expect(await claim()).toBe("stopping");
    expect(await readRun()).toMatchObject({ status: "queued", leaseOwner: null, leaseFence: 0 });
  });

  test.each(["expired", "stopped"] as const)("a %s lease cannot evaluate policy, mint a permit or record an executing effect", async (reason) => {
    const token = await lease();
    if (reason === "expired") await handle.db.update(runs).set({ leaseUntil: new Date(0) }).where(and(eq(runs.threadId, scope.threadId), eq(runs.id, scope.runId)));
    else await requestRunStop(handle.db, scope);
    let policyReads = 0;
    let audits = 0;
    let executed = 0;
    const actionScope = { ...scope, botId, initiator: "person" as const };
    const gateway = createActionGateway({ verify: createRunLeaseGuard(handle.db, token), policies: { load: async () => { policyReads++; return defaultPolicy(); } }, audit: { append: async () => { audits++; return { id: crypto.randomUUID() }; } } });
    const errorName = reason === "stopped" ? "RunStopRequestedError" : "RunLeaseLostError";
    await expect(gateway.govern(actionScope, { tool: "probe", intent: "write", toolCallId: "call", target: {}, args: undefined, execute: async () => { executed++; return "executed"; } })).rejects.toMatchObject({ name: errorName });
    expect({ policyReads, audits, executed }).toEqual({ policyReads: 0, audits: 0, executed: 0 });
    const ledger = createDbEffectLedger(handle.db, actionScope, token);
    await expect(ledger.start({ toolCallId: "call", tool: "probe", intent: "write", argsFingerprint: "a".repeat(64), decidedAuditId: crypto.randomUUID() })).rejects.toMatchObject({ name: errorName });
    expect(await handle.db.select().from(externalEffects).where(and(eq(externalEffects.userId, scope.userId), eq(externalEffects.threadId, scope.threadId)))).toEqual([]);
  });

  test("recovery never touches a live lease and concurrent recoveries requeue an untouched run once", async () => {
    const job = { name: "run.continue" as const, payload: scope };
    const receipt = await stageBackgroundJob(handle.db, { job, availableAt: new Date(0) });
    const old = await lease();
    expect(await recoverExpiredRunLeases(handle.db, { userId: scope.userId })).toEqual({ requeued: 0, settled: 0 });
    await handle.db.update(runs).set({ leaseUntil: new Date(0) }).where(and(eq(runs.threadId, scope.threadId), eq(runs.id, scope.runId)));
    const outcomes = await Promise.all([recoverExpiredRunLeases(handle.db, { userId: scope.userId }), recoverExpiredRunLeases(handle.db, { userId: scope.userId })]);
    expect(outcomes.reduce((count, result) => count + result.requeued, 0)).toBe(1);
    expect(await readRun()).toMatchObject({ status: "queued", leaseOwner: null, leaseFence: old.fence });
    expect(await isCurrentBackgroundJob(handle.db, receipt)).toBe(false);
    const current = await lease();
    expect(current.fence).toBe(old.fence + 1);
    expect(await start(old)).toEqual({ ok: false, current: null });
    expect(await start(current)).toMatchObject({ ok: true });
  });

  test("a run with a durable start is failed once after expiry and is never replayed", async () => {
    const token = await lease();
    await start(token);
    await handle.db.update(runs).set({ leaseUntil: new Date(0) }).where(and(eq(runs.threadId, scope.threadId), eq(runs.id, scope.runId)));
    expect(await recoverExpiredRunLeases(handle.db, { userId: scope.userId })).toEqual({ requeued: 0, settled: 1 });
    expect(await recoverExpiredRunLeases(handle.db, { userId: scope.userId })).toEqual({ requeued: 0, settled: 0 });
    const logged = await loadThreadEvents(handle.db, scope);
    expect(logged.map((row) => row.type)).toEqual(["RUN_STARTED", "RUN_ERROR"]);
    expect(logged[1]!.payload).toMatchObject({ code: "interrupted" });
    expect(await readRun()).toMatchObject({ status: "failed", leaseOwner: null });
  });

  test("an effect executed by an approval continuation becomes uncertain without changing the old run", async () => {
    const original = await createRun(handle.db, { threadId: scope.threadId, status: "running" });
    await transitionRun(handle.db, { threadId: scope.threadId, runId: original.id, from: ["running"], to: "waiting_input" });
    const recorded = await recordEffect(handle.db, { ...scope, runId: original.id, botId, toolCallId: "approved", tool: "probe", intent: "write", argsFingerprint: "a".repeat(64), status: "executing", decidedAuditId: crypto.randomUUID() });
    await handle.db.update(externalEffects).set({ executedRunId: scope.runId }).where(and(eq(externalEffects.userId, scope.userId), eq(externalEffects.threadId, scope.threadId), eq(externalEffects.id, recorded.effect.id)));
    await lease();
    await handle.db.update(runs).set({ leaseUntil: new Date(0) }).where(and(eq(runs.threadId, scope.threadId), eq(runs.id, scope.runId)));
    expect(await recoverExpiredRunLeases(handle.db, { userId: scope.userId })).toEqual({ requeued: 0, settled: 1 });
    expect(await handle.db.select({ status: externalEffects.status }).from(externalEffects).where(and(eq(externalEffects.userId, scope.userId), eq(externalEffects.threadId, scope.threadId), eq(externalEffects.id, recorded.effect.id)))).toEqual([{ status: "uncertain" }]);
    expect(await readRun()).toMatchObject({ status: "failed" });
    expect(await handle.db.select({ status: runs.status }).from(runs).where(and(eq(runs.threadId, scope.threadId), eq(runs.id, original.id)))).toEqual([{ status: "waiting_input" }]);
  });

  test.each(["stopped", "exhausted"] as const)("an untouched %s run is settled without another claim and has a complete event envelope", async (reason) => {
    await lease();
    if (reason === "stopped") await requestRunStop(handle.db, scope);
    await handle.db.update(runs).set({ leaseUntil: new Date(0) }).where(and(eq(runs.threadId, scope.threadId), eq(runs.id, scope.runId)));
    expect(await recoverExpiredRunLeases(handle.db, { userId: scope.userId, maxClaims: 1 })).toEqual({ requeued: 0, settled: 1 });
    expect(await readRun()).toMatchObject({ status: reason === "stopped" ? "cancelled" : "failed", leaseOwner: null });
    const logged = await loadThreadEvents(handle.db, scope);
    expect(logged.map((row) => row.type)).toEqual(["RUN_STARTED", "RUN_ERROR"]);
    expect(logged[0]!.payload).toMatchObject({ threadId: scope.threadId, runId: scope.runId });
    expect(logged[1]!.payload).toMatchObject({ code: reason === "stopped" ? "cancelled" : "interrupted" });
  });

  test.each(["stopped", "lost"] as const)("a claimed executor handles a %s lease without emitting an internal failure", async (reason) => {
    const token = await lease();
    const bot = await seedBot(handle.db, { userId: scope.userId });
    const thread = await getThreadForUser(handle.db, scope);
    const registry = new RunRegistry({ db: handle.db });
    startClaimedRun({ db: handle.db, runs: registry, lease: token, runtime: { async run() {
      if (reason === "stopped") {
        await requestRunStop(handle.db, scope);
        throw new RunStopRequestedError();
      }
      await handle.db.update(runs).set({ leaseUntil: new Date(0) }).where(and(eq(runs.threadId, scope.threadId), eq(runs.id, scope.runId)));
      throw new RunLeaseLostError();
    } } }, { actorId: scope.userId, bot, thread: thread!, runId: scope.runId, userMessages: [{ id: crypto.randomUUID(), text: "hello" }] });
    await registry.drain();
    let logged = await loadThreadEvents(handle.db, scope);
    if (reason === "lost") {
      expect(logged.some((row) => row.type === "RUN_ERROR")).toBe(false);
      expect(await recoverExpiredRunLeases(handle.db, { userId: scope.userId })).toEqual({ requeued: 0, settled: 1 });
      logged = await loadThreadEvents(handle.db, scope);
    }
    const errors = logged.filter((row) => row.type === "RUN_ERROR");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.payload).toMatchObject({ code: reason === "stopped" ? "cancelled" : "interrupted" });
    expect(await readRun()).toMatchObject({ status: reason === "stopped" ? "cancelled" : "failed" });
  });
});

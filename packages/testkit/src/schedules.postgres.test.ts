import { createEchoRuntime } from "./echo-runtime.ts";
import { and, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { type DatabaseHandle, archiveBot, archiveThread, auditEvents, backgroundJobs, claimRoutineJob, claimScheduleFire, createBot, createDb, createRun, createSchedule, createThread, deleteUsersByIds, dispatchScheduleFire, getThreadForUser, insertInterrupt, messages, offerDueSchedule, reconcileRoutineJobs, routineTasks, runInterrupts, runs, scheduleCoalesces, scheduleFires, schedules, threads } from "@ownbot/db";
import { captureLogs } from "@ownbot/runner/logging/memory-sink.ts";
import { createApp } from "@ownbot/server";
import { env } from "@ownbot/runner/env.ts";
import { ScheduleListResponseSchema, ScheduleResponseSchema, ScheduleSchema, ScheduleFireListSchema } from "@ownbot/contracts";
import { framesOf } from "@ownbot/runner/executor/internal-runtime.ts";
import { RunRegistry } from "@ownbot/runner/executor/run-registry.ts";
import { createScheduleWorker } from "./legacy-schedule-worker.ts";
import { startRun } from "@ownbot/runner/executor/run-executor.ts";
import { nextRoutineRun, nextScheduleRun } from "@ownbot/runner/services/schedule-timing.ts";
import { createScheduleService } from "@ownbot/runner/services/schedules.ts";
import { createToolRegistry } from "@ownbot/runner/tools/registry.ts";
import { scriptTurns } from "../fixtures/scripted-turns.ts";
import { askBefore, asUser, seedActor } from "./harness.ts";
import { seedBot } from "@ownbot/db/test-seed";

describe.skipIf(process.env.VERIFY_DATABASE !== "1")("schedule worker", () => {
  let handle: DatabaseHandle;
  let userId: string;
  let registry: RunRegistry;
  let now: Date;
  beforeEach(async () => {
    handle = createDb(); userId = crypto.randomUUID();
    await seedActor(handle.db, userId);
    registry = new RunRegistry({ db: handle.db });
    now = new Date(Math.floor(Date.now() / 300_000) * 300_000 + 120_000);
  });
  afterEach(async () => { await registry.drain(); await deleteUsersByIds(handle.db, [userId]); await handle.close(); });
  // Scoped to this test's users: other files share the database and run their own workers.
  const worker = (others: string[] = []) => createScheduleWorker({ db: handle.db, runs: registry, runtime: framesOf(createEchoRuntime()) }, { now: () => now, userIds: [userId, ...others] });
  /** Leases this user's pending fire, as a worker does before dispatching it. */
  async function claimDue() {
    const [fire] = await handle.db.select().from(scheduleFires).where(and(eq(scheduleFires.userId, userId), eq(scheduleFires.status, "pending")));
    const claim = await claimScheduleFire(handle.db, { userId, now, runId: fire!.runId! });
    if (!claim || claim === "settled") throw new Error("no fire to claim");
    return claim;
  }
  async function scheduled(offset = -60_000) {
    const bot = await seedBot(handle.db, { userId });
    // Due on an occurrence of the expression, as a saved routine always is.
    const row = await createSchedule(handle.db, { userId, botId: bot.id, cron: "*/5 * * * *", timezone: "UTC", prompt: "Check", nextRunAt: new Date(Math.floor((now.getTime() + offset) / 300_000) * 300_000) });
    if (typeof row === "string") throw new Error(row);
    return { bot, row };
  }
  test("fire history is paged, stable, scoped to the owner, and links only owned runs", async () => {
    const { row } = await scheduled(3_600_000);
    const run = await createRun(handle.db, { threadId: row.threadId, status: "completed", initiator: "routine" });
    await handle.db.insert(scheduleFires).values([
      { userId, scheduleId: row.id, scheduledFor: new Date(now.getTime() - 300_000), status: "skipped", reason: "busy" },
      { userId, scheduleId: row.id, scheduledFor: now, status: "started", runId: run.id },
    ]);
    const app = createApp({ durable: false, db: handle.db, runs: registry, runtime: framesOf(createEchoRuntime()) });
    const headers = { ...asUser(userId) };
    const first = await app.request(`/api/routines/${row.id}/fires?limit=1`, { headers });
    expect(first.status).toBe(200);
    const page = ScheduleFireListSchema.parse(await first.json());
    expect(page.nextOffset).toBe(1);
    expect(page.fires).toMatchObject([{ status: "fired", runId: run.id, threadId: row.threadId }]);
    const second = ScheduleFireListSchema.parse(await (await app.request(`/api/routines/${row.id}/fires?limit=1&offset=1`, { headers })).json());
    expect(second.nextOffset).toBeNull(); expect(second.fires).toMatchObject([{ status: "skipped", reason: "busy", runId: null, threadId: null }]);
    const other = crypto.randomUUID();
    await seedActor(handle.db, other);
    try {
      const otherBot = await seedBot(handle.db, { userId: other });
      const otherThread = await createThread(handle.db, { userId: other, botId: otherBot.id });
      const otherRun = await createRun(handle.db, { threadId: otherThread.id, status: "completed" });
      await handle.db.insert(scheduleFires).values({ userId, scheduleId: row.id, scheduledFor: new Date(now.getTime() + 1000), status: "failed", runId: otherRun.id });
      const safe = ScheduleFireListSchema.parse(await (await app.request(`/api/routines/${row.id}/fires?limit=1`, { headers })).json());
      expect(safe.fires).toMatchObject([{ status: "failed", runId: null, threadId: null }]);
      for (const target of [row.id, crypto.randomUUID(), "bad-id"]) {
        const hidden = await app.request(`/api/routines/${target}/fires`, { headers: { ...asUser(other) } });
        expect(hidden.status).toBe(404); expect(await hidden.json()).toEqual({ error: "not_found" });
      }
      for (const query of ["limit=51", "limit=0", "offset=-1", "offset=wat"]) expect((await app.request(`/api/routines/${row.id}/fires?${query}`, { headers })).status).toBe(400);
      expect(ScheduleFireListSchema.parse(await (await app.request(`/api/routines/${row.id}/fires?offset=20`, { headers })).json()).fires).toEqual([]);
    } finally { await deleteUsersByIds(handle.db, [other]); }
  });
  test("routine target edits require an owned thread of the same bot and no waiting delivery", async () => {
    const { row, bot } = await scheduled(3_600_000);
    const target = await createThread(handle.db, { userId, botId: bot.id });
    const app = createApp({ durable: false, db: handle.db, runs: registry, runtime: framesOf(createEchoRuntime()) });
    const patch = (threadId: string | null) => app.request(`/api/routines/${row.id}`, { method: "PATCH", headers: { ...asUser(userId), "content-type": "application/json" }, body: JSON.stringify({ threadId }) });
    expect((await patch(target.id)).status).toBe(200);
    const other = crypto.randomUUID(); await seedActor(handle.db, other);
    try {
      const otherBot = await seedBot(handle.db, { userId: other });
      const foreign = await createThread(handle.db, { userId: other, botId: otherBot.id });
      const ownOtherBot = await createBot(handle.db, { userId, name: "Other" });
      const wrongBot = await createThread(handle.db, { userId, botId: ownOtherBot.id });
      for (const id of [foreign.id, wrongBot.id, crypto.randomUUID(), "invalid", ""]) { const result = await patch(id); expect(result.status).toBe(404); expect(await result.json()).toEqual({ error: "not_found" }); }
      const own = await patch(null); expect(own.status).toBe(200); expect(ScheduleResponseSchema.parse(await own.json()).schedule.threadId).not.toBe(target.id);
      await handle.db.insert(scheduleFires).values({ userId, scheduleId: row.id, scheduledFor: now, status: "pending", kind: "webhook" });
      const blocked = await patch(target.id); expect(blocked.status).toBe(400); expect(await blocked.json()).toEqual({ error: "schedule_pending" });
      const hidden = await patch(foreign.id); expect(hidden.status).toBe(404); expect(await hidden.json()).toEqual({ error: "not_found" });
    } finally { await deleteUsersByIds(handle.db, [other]); }
  });
  test("timing validation exposes a fixed code for an invalid cron, and a one-minute cron is allowed", async () => {
    const { bot } = await scheduled(3_600_000);
    const app = createApp({ durable: false, db: handle.db, runs: registry, runtime: framesOf(createEchoRuntime()) });
    for (const [cron, expected] of [["bad cron", { error: "invalid_schedule" }]] as const) {
      const result = await app.request("/api/routines", { method: "POST", headers: { ...asUser(userId), "content-type": "application/json" }, body: JSON.stringify({ botId: bot.id, prompt: "Check", cron, timezone: "UTC" }) });
      expect(result.status).toBe(400); expect(await result.json()).toEqual(expected);
    }
    const everyMinute = await app.request("/api/routines", { method: "POST", headers: { ...asUser(userId), "content-type": "application/json" }, body: JSON.stringify({ botId: bot.id, name: "Every minute", prompt: "Check", cron: "* * * * *", timezone: "UTC" }) });
    expect(everyMinute.status).toBe(201);
  });
  test("a scoped worker touches only its own users' due routines", async () => {
    const other = crypto.randomUUID();
    await seedActor(handle.db, other);
    try {
      const bot = await seedBot(handle.db, { userId: other });
      const theirs = await createSchedule(handle.db, { userId: other, botId: bot.id, cron: "*/5 * * * *", timezone: "UTC", prompt: "Check", nextRunAt: new Date(now.getTime() - 120_000) });
      if (typeof theirs === "string") throw new Error(theirs);
      await worker().sweep();
      expect(await handle.db.select().from(scheduleFires).where(eq(scheduleFires.scheduleId, theirs.id))).toHaveLength(0);
      await createScheduleWorker({ db: handle.db, runs: registry, runtime: framesOf(createEchoRuntime()) }, { now: () => now, userIds: [other] }).sweep();
      await registry.drain();
      expect((await handle.db.select().from(scheduleFires).where(eq(scheduleFires.scheduleId, theirs.id)))[0]?.status).toBe("started");
    } finally { await deleteUsersByIds(handle.db, [other]); }
  });
  test("two workers start exactly one run for a fire", async () => {
    const { row } = await scheduled();
    await Promise.all([worker().sweep(), worker().sweep()]);
    await registry.drain();
    const fires = await handle.db.select().from(scheduleFires).where(eq(scheduleFires.scheduleId, row.id));
    const found = await handle.db.select().from(runs).where(eq(runs.threadId, row.threadId));
    expect(fires).toHaveLength(1); expect(fires[0]!.status).toBe("started");
    expect(found).toHaveLength(1); expect(found[0]!.initiator).toBe("routine");
  });
  test("two workers on separate connections and registries, one paused mid-dispatch: one run, and the job closes", async () => {
    const { row } = await scheduled();
    const [first, second] = [createDb(), createDb()];
    const [firstRuns, secondRuns] = [new RunRegistry({ db: first.db }), new RunRegistry({ db: second.db })];
    const workerOn = (db: DatabaseHandle, runs: RunRegistry, beforeRunStart?: () => Promise<void>) =>
      createScheduleWorker({ db: db.db, runs, runtime: framesOf(createEchoRuntime()) }, { now: () => now, userIds: [userId], beforeRunStart });
    let reachedDispatch!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => { reachedDispatch = resolve; });
    const held = new Promise<void>((resolve) => { release = resolve; });
    // The dispatch has locked its fire and has yet to start the queued run.
    const firstSweep = workerOn(first, firstRuns, async () => {
      reachedDispatch();
      await held;
    }).sweep();
    try {
      await Promise.race([entered, firstSweep.then(() => { throw new Error("The first worker finished before reaching dispatch"); })]);
      // Past every lease the first worker took: the second may reclaim what is not locked.
      now = new Date(now.getTime() + 61_000);
      await workerOn(second, secondRuns).sweep();
      const queued = await handle.db.select().from(runs).where(eq(runs.threadId, row.threadId));
      expect(queued).toMatchObject([{ status: "queued" }]);
      expect(await handle.db.select().from(backgroundJobs)
        .where(and(eq(backgroundJobs.userId, userId), eq(backgroundJobs.runId, queued[0]!.id))))
        .toMatchObject([{ attempts: 2, finishedAt: null }]);
      release();
      await firstSweep;
      await Promise.all([firstRuns.drain(), secondRuns.drain()]);
      // The second worker took the job while the first still held its fire, so the first could not
      // close it; once the second's lease ends, a sweep finds the fire settled and closes it.
      now = new Date(now.getTime() + 61_000);
      await workerOn(second, secondRuns).sweep();
      await secondRuns.drain();
    } finally {
      release();
      await firstSweep;
      await Promise.all([firstRuns.drain(), secondRuns.drain()]);
      await Promise.all([first.close(), second.close()]);
    }
    expect(await handle.db.select().from(runs).where(eq(runs.threadId, row.threadId))).toMatchObject([{ status: "completed" }]);
    const [fire] = await handle.db.select().from(scheduleFires).where(eq(scheduleFires.scheduleId, row.id));
    expect(fire!.status).toBe("started");
    expect((await handle.db.select().from(backgroundJobs).where(eq(backgroundJobs.runId, fire!.runId!)))[0]!.finishedAt).not.toBeNull();
  });
  test("a delay trigger and two cron triggers each fire from the database", async () => {
    const bot = await seedBot(handle.db, { userId });
    const service = createScheduleService(handle.db, { now: () => now });
    const delayed = await service.create(userId, { botId: bot.id, prompt: "Later", triggers: [{ type: "delay", delaySeconds: 600 }] });
    const twice = await service.create(userId, { botId: bot.id, prompt: "Twice", triggers: [{ type: "cron", cron: "0 * * * *", timezone: "UTC" }, { type: "cron", cron: "30 * * * *", timezone: "UTC" }] });
    const start = now.getTime();
    for (let step = 0; step < 3; step++) {
      const due = (await handle.db.select().from(schedules).where(and(eq(schedules.userId, userId), eq(schedules.enabled, true)))).map((schedule) => schedule.nextRunAt!.getTime());
      now = new Date(Math.min(...due));
      await worker().sweep();
      await registry.drain();
    }
    const firesOf = async (id: string) => (await handle.db.select().from(scheduleFires).where(eq(scheduleFires.scheduleId, id)).orderBy(scheduleFires.scheduledFor)).map((fire) => [fire.status, fire.kind, fire.scheduledFor.getUTCMinutes()]);
    expect(await firesOf(delayed.id)).toEqual([["started", "once", new Date(start + 600_000).getUTCMinutes()]]);
    expect((await handle.db.select().from(schedules).where(eq(schedules.id, delayed.id)))[0]!.enabled).toBe(false);
    const fired = await firesOf(twice.id);
    expect(fired).toHaveLength(2);
    expect(fired.every(([status, kind]) => status === "started" && kind === "cron")).toBe(true);
    expect(fired.map(([, , minute]) => minute).sort()).toEqual([0, 30]);
  });
  test("an abandoned claim is recovered once after its lease", async () => {
    const { row } = await scheduled();
    await offerDueSchedule(handle.db, { userId, now, minIntervalMs: 300_000, next: nextScheduleRun });
    await claimDue();
    now = new Date(now.getTime() + 61_000);
    await Promise.all([worker().sweep(), worker().sweep()]);
    await registry.drain();
    expect(await handle.db.select().from(runs).where(eq(runs.threadId, row.threadId))).toHaveLength(1);
    expect((await handle.db.select().from(scheduleFires).where(eq(scheduleFires.scheduleId, row.id)))[0]!.status).toBe("started");
  });
  test("disabling and re-enabling cancels an unstarted claimed fire", async () => {
    const { row } = await scheduled();
    await offerDueSchedule(handle.db, { userId, now, minIntervalMs: 300_000, next: nextScheduleRun });
    await claimDue();
    const service = createScheduleService(handle.db);
    await service.disable(userId, row.id);
    await service.enable(userId, row.id);
    await handle.db.update(schedules).set({ nextRunAt: new Date(now.getTime() + 600_000) }).where(eq(schedules.id, row.id));
    now = new Date(now.getTime() + 61_000);
    await worker().sweep();
    expect(await handle.db.select().from(runs).where(eq(runs.threadId, row.threadId))).toHaveLength(0);
    expect((await handle.db.select().from(scheduleFires).where(eq(scheduleFires.scheduleId, row.id)))[0]).toMatchObject({ status: "skipped", reason: "disabled" });
  });
  test("a crash after run insertion cannot start the same fire twice", async () => {
    const { row, bot } = await scheduled();
    await offerDueSchedule(handle.db, { userId, now, minIntervalMs: 300_000, next: nextScheduleRun });
    const claim = await claimDue();
    const thread = await getThreadForUser(handle.db, { userId, threadId: row.threadId });
    await startRun({ db: handle.db, runs: registry, runtime: framesOf(createEchoRuntime()) }, { actorId: userId, bot, thread: thread!, runId: claim!.runId, initiator: "routine", queuedRoutine: true, userMessages: [{ id: crypto.randomUUID(), text: row.prompt }] });
    await registry.drain();
    now = new Date(now.getTime() + 61_000);
    await worker().sweep();
    expect(await handle.db.select().from(runs).where(eq(runs.threadId, row.threadId))).toHaveLength(1);
    expect((await handle.db.select().from(scheduleFires).where(eq(scheduleFires.scheduleId, row.id)))[0]!.status).toBe("started");
  });
  test("a crash after writing the run but before playback recovers the same run", async () => {
    const { row } = await scheduled();
    await offerDueSchedule(handle.db, { userId, now, minIntervalMs: 300_000, next: nextScheduleRun });
    const [queued] = await handle.db.select().from(runs).where(eq(runs.threadId, row.threadId));
    expect(queued?.status).toBe("queued");
    await handle.db.delete(backgroundJobs).where(eq(backgroundJobs.runId, queued!.id));
    await reconcileRoutineJobs(handle.db, userId);
    expect(await handle.db.select().from(backgroundJobs).where(eq(backgroundJobs.runId, queued!.id))).toHaveLength(1);
    now = new Date(now.getTime() + 61_000);
    await worker().sweep();
    await registry.drain();
    const found = await handle.db.select().from(runs).where(eq(runs.threadId, row.threadId));
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ id: queued!.id, status: "completed" });
  });
  test("startup restores a run that was marked running before playback", async () => {
    const { row, bot } = await scheduled();
    await offerDueSchedule(handle.db, { userId, now, minIntervalMs: 300_000, next: nextScheduleRun });
    const [queued] = await handle.db.select().from(runs).where(eq(runs.threadId, row.threadId));
    const thread = await getThreadForUser(handle.db, { userId, threadId: row.threadId });
    vi.spyOn(registry, "start").mockImplementationOnce(() => { throw new Error("process stopped"); });
    await expect(startRun({ db: handle.db, runs: registry, runtime: framesOf(createEchoRuntime()) }, { actorId: userId, bot, thread: thread!, runId: queued!.id, initiator: "routine", queuedRoutine: true, userMessages: [{ id: crypto.randomUUID(), text: row.prompt }] })).rejects.toThrow("process stopped");
    await reconcileRoutineJobs(handle.db, userId);
    await worker().sweep();
    await registry.drain();
    const found = await handle.db.select().from(runs).where(eq(runs.threadId, row.threadId));
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ id: queued!.id, status: "completed" });
  });
  test("a playback startup error does not delete a committed run", async () => {
    const { row } = await scheduled();
    vi.spyOn(registry, "start").mockImplementationOnce(() => { throw new Error("process stopped"); });
    await worker().sweep();
    const [before] = await handle.db.select().from(runs).where(eq(runs.threadId, row.threadId));
    expect(before?.status).toBe("running");
    await reconcileRoutineJobs(handle.db, userId);
    await worker().sweep();
    await registry.drain();
    const found = await handle.db.select().from(runs).where(eq(runs.threadId, row.threadId));
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ id: before!.id, status: "completed" });
  });
  test("reconciliation never replays a run whose start event was committed", async () => {
    const { row, bot } = await scheduled();
    await offerDueSchedule(handle.db, { userId, now, minIntervalMs: 300_000, next: nextScheduleRun });
    const [queued] = await handle.db.select().from(runs).where(eq(runs.threadId, row.threadId));
    const thread = await getThreadForUser(handle.db, { userId, threadId: row.threadId });
    let announce!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { announce = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const runtime = framesOf({ run: async (input, events) => { announce(); await gate; await events({ type: "run.completed", payload: { threadId: input.threadId, runId: input.runId } }); } });
    try {
      await startRun({ db: handle.db, runs: registry, runtime }, { actorId: userId, bot, thread: thread!, runId: queued!.id, initiator: "routine", queuedRoutine: true, userMessages: [{ id: crypto.randomUUID(), text: row.prompt }] });
      await started;
      await reconcileRoutineJobs(handle.db, userId);
      expect((await handle.db.select().from(runs).where(eq(runs.threadId, row.threadId)))[0]!.status).toBe("running");
    } finally { release(); await registry.drain(); }
  });
  test("downtime produces one catch-up and records remaining fires as coalesced", async () => {
    const { row } = await scheduled(-3_600_000);
    const logs = captureLogs();
    try {
      await worker().sweep();
      await registry.drain();
    } finally { logs.restore(); }
    const fires = await handle.db.select().from(scheduleFires).where(eq(scheduleFires.scheduleId, row.id));
    expect(fires.filter((fire) => fire.status === "started")).toHaveLength(1);
    expect(fires.filter((fire) => fire.reason === "coalesced")).toHaveLength(12);
    // The next wake-up is the first slot after the database's now, not one of the missed ones.
    expect((await handle.db.select().from(schedules).where(eq(schedules.id, row.id)))[0]!.nextRunAt).toEqual(new Date(Math.floor(now.getTime() / 300_000) * 300_000 + 300_000));
    expect(await handle.db.select().from(runs).where(eq(runs.threadId, row.threadId))).toHaveLength(1);
    // One line for the whole batch.
    expect(logs.events.filter((event) => event.event === "schedule.skipped")).toEqual([expect.objectContaining({ scheduleId: row.id, reason: "coalesced", count: 12 })]);
  });
  test("large missed-fire ledgers resume in batches without another catch-up", async () => {
    const { row } = await scheduled(-36_000_000);
    await worker().sweep();
    await registry.drain();
    expect(await handle.db.select().from(scheduleCoalesces).where(eq(scheduleCoalesces.scheduleId, row.id))).toHaveLength(1);
    await worker().sweep();
    expect(await handle.db.select().from(scheduleCoalesces).where(eq(scheduleCoalesces.scheduleId, row.id))).toHaveLength(0);
    const fires = await handle.db.select().from(scheduleFires).where(eq(scheduleFires.scheduleId, row.id));
    expect(fires.filter((fire) => fire.status === "started")).toHaveLength(1);
    expect(fires.filter((fire) => fire.reason === "coalesced")).toHaveLength(120);
  });
  test("multiple triggers and model settings are scoped to the origin thread", async () => {
    const bot = await seedBot(handle.db, { userId });
    const thread = await createThread(handle.db, { userId, botId: bot.id });
    const other = crypto.randomUUID();
    await seedActor(handle.db, other);
    try {
      const app = createApp({ durable: false, db: handle.db, runs: registry, routineNow: () => now });
      const request = (body: unknown, actor = userId) => app.request("/api/routines", { method: "POST", headers: { ...asUser(actor), "content-type": "application/json" }, body: JSON.stringify(body) });
      const hour = now.getUTCHours();
      const body = { botId: bot.id, threadId: thread.id, name: "Morning", prompt: "Check", modelId: "test-model", thinkingLevel: "high", triggers: [
        { type: "cron", cron: `0 ${(hour + 8) % 24} * * *`, timezone: "UTC" },
        { type: "cron", cron: `0 ${(hour + 16) % 24} * * *`, timezone: "UTC" },
      ] };
      expect((await request(body, other)).status).toBe(404);
      const otherBot = await seedBot(handle.db, { userId: other });
      expect((await request({ ...body, botId: otherBot.id }, other)).status).toBe(404);
      expect((await request({ ...body, threadId: "" })).status).toBe(404);
      // The user's own thread, but of another of their bots.
      const side = await createBot(handle.db, { userId, name: "Side", runtimeKind: "cli" });
      const sideThread = await createThread(handle.db, { userId, botId: side.id });
      const crossed = await request({ ...body, threadId: sideThread.id });
      expect(crossed.status).toBe(404);
      expect(await crossed.json()).toEqual({ error: "not_found" });
      const created = await request(body);
      expect(created.status).toBe(201);
      const { schedule } = ScheduleResponseSchema.parse(await created.json());
      expect(schedule).toMatchObject({ threadId: thread.id, name: "Morning", modelId: "test-model", thinkingLevel: "high" });
      expect(schedule.triggers).toHaveLength(2);
      expect(schedule.triggers.filter((trigger) => trigger.type === "once")).toHaveLength(0);
      // Names are unique per bot, like rakazo.
      const again = await request(body);
      expect(again.status).toBe(409);
      expect(await again.json()).toEqual({ error: "duplicate_name" });
      expect((await request({ ...body, triggers: [{ type: "once", runAt: "2000-01-01T00:00:00Z" }] })).status).toBe(400);
      expect((await request({ ...body, triggers: [{ type: "cron", cron: "0 9 * * *", timezone: "invalid" }] })).status).toBe(400);
    } finally { await deleteUsersByIds(handle.db, [other]); }
  });
  test("a one-shot uses the saved model and thinking level and disables after firing", async () => {
    const bot = await seedBot(handle.db, { userId });
    const due = new Date(now.getTime() - 60_000);
    const row = await createSchedule(handle.db, { userId, botId: bot.id, cron: "0 0 * * *", timezone: "UTC", prompt: "Check", nextRunAt: due, modelId: "pinned-model", thinkingLevel: "high", triggers: [{ type: "once", runAt: due.toISOString() }] });
    if (typeof row === "string") throw new Error(row);
    const seen: Array<{ modelId?: string; thinkingLevel?: string }> = [];
    const runtime = framesOf({ run: async (input, events) => { seen.push({ modelId: input.modelId, thinkingLevel: input.thinkingLevel }); await events({ type: "run.completed", payload: { threadId: input.threadId, runId: input.runId } }); } });
    const oneShotWorker = createScheduleWorker({ db: handle.db, runs: registry, runtime }, { now: () => now, userIds: [userId] });
    await offerDueSchedule(handle.db, { userId, now, minIntervalMs: 300_000, next: nextRoutineRun });
    await handle.db.update(schedules).set({ modelId: "new-model", thinkingLevel: "low" }).where(eq(schedules.id, row.id));
    await oneShotWorker.sweep();
    await registry.drain();
    expect(seen).toEqual([{ modelId: "pinned-model", thinkingLevel: "high" }]);
    expect((await handle.db.select().from(schedules).where(eq(schedules.id, row.id)))[0]).toMatchObject({ enabled: false, nextRunAt: null });
  });
  async function oneShot() {
    const bot = await seedBot(handle.db, { userId });
    const due = new Date(now.getTime() - 60_000);
    const row = await createSchedule(handle.db, { userId, botId: bot.id, cron: "0 0 * * *", timezone: "UTC", prompt: "Remind", nextRunAt: due, triggers: [{ type: "once", runAt: due.toISOString() }] });
    if (typeof row === "string") throw new Error(row);
    return { bot, row };
  }
  test("a one-shot due while a person's run holds the thread stays queued and runs once the thread is free", async () => {
    const { row } = await oneShot();
    const person = await createRun(handle.db, { threadId: row.threadId, status: "running" });
    await worker().sweep();
    const [fire] = await handle.db.select().from(scheduleFires).where(eq(scheduleFires.scheduleId, row.id));
    expect(fire).toMatchObject({ status: "pending", kind: "once" });
    const [queued] = await handle.db.select().from(runs).where(and(eq(runs.threadId, row.threadId), eq(runs.id, fire!.runId!)));
    expect(queued?.status).toBe("queued");
    expect((await handle.db.select().from(schedules).where(eq(schedules.id, row.id)))[0]!.enabled).toBe(true);
    // Waiting does not use up the job's attempts.
    expect((await handle.db.select().from(backgroundJobs).where(eq(backgroundJobs.runId, fire!.runId!)))[0]!.attempts).toBe(0);
    // Not re-tried in the same moment: the job sleeps for about one sweep.
    await worker().sweep();
    expect((await handle.db.select().from(runs).where(eq(runs.id, fire!.runId!)))[0]!.status).toBe("queued");
    await handle.db.update(runs).set({ status: "completed", finishedAt: now }).where(eq(runs.id, person.id));
    now = new Date(now.getTime() + 21_000);
    await worker().sweep();
    await registry.drain();
    expect((await handle.db.select().from(scheduleFires).where(eq(scheduleFires.scheduleId, row.id)))[0]).toMatchObject({ status: "started", runId: fire!.runId });
    expect((await handle.db.select().from(runs).where(eq(runs.id, fire!.runId!)))[0]!.status).toBe("completed");
    expect((await handle.db.select().from(schedules).where(eq(schedules.id, row.id)))[0]!.enabled).toBe(false);
  });
  test("a one-shot due while an approval is pending in its thread waits for the answer", async () => {
    const { row, bot } = await oneShot();
    const waiting = await createRun(handle.db, { threadId: row.threadId, status: "waiting_input", initiator: "routine" });
    await handle.db.insert(messages).values({ id: `anchor-${waiting.id}`, threadId: row.threadId, role: "assistant", content: {}, runId: waiting.id });
    const interrupt = await insertInterrupt(handle.db, { userId, botId: bot.id, threadId: row.threadId, runId: waiting.id, kind: "remote_approval", origin: "remote", remoteInterruptId: "remote", reason: "tool_call", toolCallId: "call", anchorMessageId: `anchor-${waiting.id}`, effectId: null, expiresAt: new Date(now.getTime() + 3_600_000) });
    await worker().sweep();
    expect((await handle.db.select().from(scheduleFires).where(eq(scheduleFires.scheduleId, row.id)))[0]!.status).toBe("pending");
    await handle.db.update(runInterrupts).set({ status: "cancelled", resolvedAt: now }).where(eq(runInterrupts.id, interrupt.id));
    now = new Date(now.getTime() + 21_000);
    await worker().sweep();
    await registry.drain();
    expect((await handle.db.select().from(scheduleFires).where(eq(scheduleFires.scheduleId, row.id)))[0]!.status).toBe("started");
  });
  test("a recurring fire on a busy thread is still skipped", async () => {
    const { row } = await scheduled();
    await createRun(handle.db, { threadId: row.threadId, status: "running" });
    await worker().sweep();
    expect((await handle.db.select().from(scheduleFires).where(eq(scheduleFires.scheduleId, row.id)))[0]).toMatchObject({ status: "skipped", reason: "busy", kind: "cron" });
  });
  test("a poisoned ledger of one user is dropped and logged; the next user's routines still fire", async () => {
    // Owners are swept in id order: the poisoned user comes first.
    const [poisoned, healthy] = [crypto.randomUUID(), crypto.randomUUID()].sort();
    const logs = captureLogs();
    try {
      for (const id of [poisoned!, healthy!]) await seedActor(handle.db, id);
      const theirs = await createSchedule(handle.db, { userId: poisoned!, botId: (await seedBot(handle.db, { userId: poisoned! })).id, cron: "*/5 * * * *", timezone: "UTC", prompt: "Check", nextRunAt: new Date(now.getTime() + 600_000) });
      const due = await createSchedule(handle.db, { userId: healthy!, botId: (await seedBot(handle.db, { userId: healthy! })).id, cron: "*/5 * * * *", timezone: "UTC", prompt: "Check", nextRunAt: new Date(now.getTime() - 120_000) });
      if (typeof theirs === "string" || typeof due === "string") throw new Error("not created");
      await handle.db.insert(scheduleCoalesces).values({ userId: poisoned!, scheduleId: theirs.id, cursor: new Date(now.getTime() - 3_600_000), until: now, cron: "not a cron", timezone: "UTC" });
      const scoped = createScheduleWorker({ db: handle.db, runs: registry, runtime: framesOf(createEchoRuntime()) }, { now: () => now, userIds: [poisoned!, healthy!] });
      await scoped.sweep();
      await registry.drain();
      expect((await handle.db.select().from(scheduleFires).where(eq(scheduleFires.scheduleId, due.id)))[0]?.status).toBe("started");
      expect(await handle.db.select().from(scheduleCoalesces).where(eq(scheduleCoalesces.scheduleId, theirs.id))).toHaveLength(0);
      expect(logs.events).toContainEqual(expect.objectContaining({ event: "schedule.failed", scheduleId: theirs.id, errorName: "CoalescedLedgerError" }));
    } finally { logs.restore(); await registry.drain(); await deleteUsersByIds(handle.db, [poisoned!, healthy!]); }
  });
  test("a floor raised after a routine was saved skips the occurrences that come too soon, never disables it", async () => {
    // On a five-minute boundary (now is two minutes past one).
    const { row } = await scheduled(-120_000);
    const due = row.nextRunAt!.getTime();
    // Saved under a 5-minute floor; the operator now requires 10.
    for (let i = 0; i < 3; i++) {
      now = new Date(due + i * 600_000);
      expect(await offerDueSchedule(handle.db, { userId, now, minIntervalMs: 600_000, next: nextRoutineRun })).toMatchObject({ invalid: false, tooFrequent: 1 });
    }
    const fires = await handle.db.select().from(scheduleFires).where(eq(scheduleFires.scheduleId, row.id)).orderBy(scheduleFires.scheduledFor);
    expect(fires.map((fire) => [(fire.scheduledFor.getTime() - due) / 60_000, fire.status, fire.reason])).toEqual([
      // The first run never started, so the later on-time fires coalesce into it (rakazo routine-coalescing).
      [0, "pending", null], [5, "skipped", "too_frequent"], [10, "skipped", "coalesced"], [15, "skipped", "too_frequent"], [20, "skipped", "coalesced"], [25, "skipped", "too_frequent"],
    ]);
    expect((await handle.db.select().from(schedules).where(eq(schedules.id, row.id)))[0]).toMatchObject({ enabled: true, nextRunAt: new Date(due + 30 * 60_000) });
  });
  test("a routine fires across both America/New_York transitions and stays enabled", async () => {
    const bot = await seedBot(handle.db, { userId });
    const at = (day: string, times: string[]) => times.map((time) => `${day}T${time}:00.000Z`);
    const cases: Array<[string, string[]]> = [
      ["*/5 * * * *", at("2026-03-08", ["06:50", "06:55", "07:00", "07:05"])],
      ["*/5 * * * *", at("2026-11-01", ["05:50", "05:55", "07:00", "07:05"])],
      ["30 1 * * *", ["2026-03-08T06:30:00.000Z", "2026-03-09T05:30:00.000Z"]],
      ["30 1 * * *", ["2026-11-01T05:30:00.000Z", "2026-11-02T06:30:00.000Z"]],
    ];
    for (const [expression, expected] of cases) {
      const row = await createSchedule(handle.db, { userId, botId: bot.id, cron: expression, timezone: "America/New_York", prompt: "Check", nextRunAt: new Date(expected[0]!) });
      if (typeof row === "string") throw new Error(row);
      const fired: string[] = [];
      for (let i = 0; i < expected.length; i++) {
        const [current] = await handle.db.select().from(schedules).where(eq(schedules.id, row.id));
        expect(current).toMatchObject({ enabled: true });
        now = current!.nextRunAt!;
        expect(await offerDueSchedule(handle.db, { userId, now, minIntervalMs: 300_000, next: nextRoutineRun })).toMatchObject({ scheduleId: row.id, invalid: false, tooFrequent: 0 });
        fired.push(now.toISOString());
      }
      expect(fired).toEqual(expected);
      expect((await handle.db.select().from(schedules).where(eq(schedules.id, row.id)))[0]!.enabled).toBe(true);
      // Out of the way of the next case, whose clock is later.
      await handle.db.update(schedules).set({ enabled: false }).where(eq(schedules.id, row.id));
    }
  });
  test("a dispatch that loses the lock to another gives the job back its attempt and runs it later", async () => {
    const { row } = await scheduled();
    const other = createDb();
    let locked!: () => void;
    let release!: () => void;
    const held = new Promise<void>((resolve) => { locked = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    // The key a worker scoped to this user locks (dispatchScheduleFire).
    const holder = other.db.transaction(async (tx) => { await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`routine_dispatch:${userId}`}, 0))`); locked(); await gate; });
    try {
      await held;
      await worker().sweep();
      const [fire] = await handle.db.select().from(scheduleFires).where(eq(scheduleFires.scheduleId, row.id));
      expect(fire).toMatchObject({ status: "pending", leaseToken: null });
      expect((await handle.db.select().from(backgroundJobs).where(eq(backgroundJobs.runId, fire!.runId!)))[0]!.attempts).toBe(0);
    } finally { release(); await holder; await other.close(); }
    now = new Date(now.getTime() + 21_000);
    await worker().sweep();
    await registry.drain();
    expect((await handle.db.select().from(scheduleFires).where(eq(scheduleFires.scheduleId, row.id)))[0]!.status).toBe("started");
  });
  test("an abandoned job lease is reclaimed after it ends, without a restart, and runs once", async () => {
    const { row } = await scheduled();
    await offerDueSchedule(handle.db, { userId, now, minIntervalMs: 300_000, next: nextRoutineRun });
    // A worker took the job and died before claiming its fire.
    expect(await claimRoutineJob(handle.db, { userId, now })).toMatchObject({ state: "claimed" });
    await worker().sweep();
    expect((await handle.db.select().from(runs).where(eq(runs.threadId, row.threadId)))[0]!.status).toBe("queued");
    now = new Date(now.getTime() + 61_000);
    await worker().sweep();
    await registry.drain();
    const found = await handle.db.select().from(runs).where(eq(runs.threadId, row.threadId));
    expect(found).toHaveLength(1);
    expect(found[0]!.status).toBe("completed");
    expect((await handle.db.select().from(backgroundJobs).where(eq(backgroundJobs.runId, found[0]!.id)))[0]).toMatchObject({ attempts: 2 });
  });
  test("archiving a routine's bot or thread pauses it", async () => {
    const bot = await createBot(handle.db, { userId, name: "Side", runtimeKind: "cli" });
    const fields = { userId, cron: "*/5 * * * *", timezone: "UTC", prompt: "Check", nextRunAt: new Date(now.getTime() + 600_000) };
    const onBot = await createSchedule(handle.db, { ...fields, botId: bot.id });
    const onThread = await createSchedule(handle.db, { ...fields, botId: (await seedBot(handle.db, { userId })).id });
    if (typeof onBot === "string" || typeof onThread === "string") throw new Error("not created");
    await archiveBot(handle.db, { userId, botId: bot.id });
    await archiveThread(handle.db, { userId, threadId: onThread.threadId });
    for (const id of [onBot.id, onThread.id]) expect((await handle.db.select().from(schedules).where(eq(schedules.id, id)))[0]!.enabled).toBe(false);
  });
  test("a due fire whose thread was archived behind the routine's back pauses the routine", async () => {
    const { row } = await scheduled();
    await handle.db.update(threads).set({ archivedAt: now }).where(eq(threads.id, row.threadId));
    await worker().sweep();
    expect((await handle.db.select().from(scheduleFires).where(eq(scheduleFires.scheduleId, row.id)))[0]).toMatchObject({ status: "skipped", reason: "disabled" });
    expect((await handle.db.select().from(schedules).where(eq(schedules.id, row.id)))[0]!.enabled).toBe(false);
  });
  test("due times, delays and the past are read from the database's clock, not the server's", async () => {
    const bot = await seedBot(handle.db, { userId });
    const service = createScheduleService(handle.db);
    // The server's clock is a year behind the database's.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(Date.now() - 365 * 86_400_000));
    try {
      const [time] = await handle.db.execute<{ now: Date }>(sql`select clock_timestamp() as now`);
      const dbNow = time!.now;
      const created = await service.create(userId, { botId: bot.id, prompt: "Later", triggers: [{ type: "delay", delaySeconds: 600 }] });
      const due = Date.parse(created.nextRunAt!);
      expect(Math.abs(due - (new Date(dbNow).getTime() + 600_000))).toBeLessThan(60_000);
      // A time in the server's future but the database's past is refused.
      await expect(service.create(userId, { botId: bot.id, prompt: "Past", triggers: [{ type: "once", runAt: new Date(new Date(dbNow).getTime() - 3_600_000).toISOString() }] })).rejects.toMatchObject({ code: "invalid_schedule" });
    } finally { vi.useRealTimers(); }
  });
  test("the API shows no placeholder cron for a routine without a recurring trigger", async () => {
    const bot = await seedBot(handle.db, { userId });
    const service = createScheduleService(handle.db, { now: () => now });
    const oneShot = await service.create(userId, { botId: bot.id, prompt: "Once", triggers: [{ type: "delay", delaySeconds: 600 }] });
    expect(oneShot).toMatchObject({ cron: null, timezone: null });
    const recurring = await service.create(userId, { botId: bot.id, prompt: "Daily", triggers: [{ type: "cron", cron: "0 9 * * *", timezone: "Asia/Ho_Chi_Minh" }] });
    expect(recurring).toMatchObject({ cron: "0 9 * * *", timezone: "Asia/Ho_Chi_Minh" });
    const legacy = await service.create(userId, { botId: bot.id, prompt: "Legacy", cron: "*/15 * * * *", timezone: "UTC" });
    expect(ScheduleSchema.parse(legacy)).toMatchObject({ cron: "*/15 * * * *", timezone: "UTC" });
  });
  test("a task names a routine of its own user; deleting the routine keeps the task as history", async () => {
    const { row } = await scheduled();
    await worker().sweep();
    await registry.drain();
    const [task] = await handle.db.select().from(routineTasks).where(eq(routineTasks.scheduleId, row.id));
    expect(task).toBeDefined();
    const other = crypto.randomUUID();
    await seedActor(handle.db, other);
    try {
      const theirBot = await seedBot(handle.db, { userId: other });
      const theirThread = await createThread(handle.db, { userId: other, botId: theirBot.id });
      await expect(handle.db.insert(routineTasks).values({ userId: other, botId: theirBot.id, threadId: theirThread.id, prompt: "x", scheduleId: row.id })).rejects.toMatchObject({ cause: { constraint_name: "routine_tasks_schedule_user_fk" } });
    } finally { await deleteUsersByIds(handle.db, [other]); }
    expect(await createScheduleService(handle.db).remove(userId, row.id)).toBeUndefined();
    expect((await handle.db.select().from(routineTasks).where(eq(routineTasks.id, task!.id)))[0]).toMatchObject({ scheduleId: null });
    expect(await handle.db.select().from(runs).where(eq(runs.threadId, row.threadId))).toHaveLength(1);
  });
  test("the worker's per-user scans have their indexes", async () => {
    const rows = await handle.db.execute<{ indexdef: string }>(sql`select indexdef from pg_indexes where indexname in ('schedules_due_idx', 'schedule_fires_user_status_lease_idx', 'background_jobs_user_finished_idx') order by indexname`);
    expect(rows.map((index) => index.indexdef.replace(/^.* USING btree /, ""))).toEqual(["(user_id, finished_at)", "(user_id, status, lease_until)", "(user_id, enabled, next_run_at)"]);
  });
  test("a job that exhausts its attempts is settled without starting a run", async () => {
    const { row } = await scheduled();
    await offerDueSchedule(handle.db, { userId, now, minIntervalMs: 300_000, next: nextScheduleRun });
    await handle.db.update(backgroundJobs).set({ attempts: 10 }).where(eq(backgroundJobs.userId, userId));
    await worker().sweep();
    expect((await handle.db.select().from(runs).where(eq(runs.threadId, row.threadId)))[0]!.status).toBe("cancelled");
    expect((await handle.db.select().from(scheduleFires).where(eq(scheduleFires.scheduleId, row.id)))[0]).toMatchObject({ status: "failed", reason: "attempts_exhausted" });
  });
  test("an unreadable stored cron is disabled without blocking another schedule", async () => {
    const broken = await scheduled(-120_000);
    const healthy = await scheduled(-60_000);
    await handle.db.update(schedules).set({ cron: "invalid" }).where(eq(schedules.id, broken.row.id));
    await worker().sweep();
    await registry.drain();
    expect((await handle.db.select().from(schedules).where(eq(schedules.id, broken.row.id)))[0]!.enabled).toBe(false);
    expect((await handle.db.select().from(scheduleFires).where(eq(scheduleFires.scheduleId, broken.row.id)))[0]).toMatchObject({ status: "failed", reason: "invalid_schedule" });
    expect((await handle.db.select().from(scheduleFires).where(eq(scheduleFires.scheduleId, healthy.row.id)))[0]!.status).toBe("started");
  });
  test("the per-user routine limit records busy", async () => {
    const { row, bot } = await scheduled();
    for (let i = 0; i < 4; i++) { const thread = await createThread(handle.db, { userId, botId: bot.id }); await createRun(handle.db, { threadId: thread.id, status: "running", initiator: "routine" }); }
    await worker().sweep();
    expect((await handle.db.select().from(scheduleFires).where(eq(scheduleFires.scheduleId, row.id)))[0]).toMatchObject({ status: "skipped", reason: "busy" });
  });
  test("the configured global cap applies below the per-user cap", async () => {
    const { row, bot } = await scheduled();
    for (let i = 0; i < 2; i++) {
      const thread = await createThread(handle.db, { userId, botId: bot.id });
      await createRun(handle.db, { threadId: thread.id, status: "running", initiator: "routine" });
    }
    await offerDueSchedule(handle.db, { userId, now, minIntervalMs: 300_000, next: nextRoutineRun });
    const claim = await claimDue();
    const start = vi.fn(async () => "started" as const);
    expect(await dispatchScheduleFire(handle.db, { claim: claim!, now, maxConcurrent: 2, scope: [userId], start })).toEqual({ outcome: "busy" });
    expect(start).not.toHaveBeenCalled();
    expect((await handle.db.select().from(scheduleFires).where(eq(scheduleFires.scheduleId, row.id)))[0]!.reason).toBe("busy");
  });
  test("four runs for one user do not consume another user's allowance, but eight fill the global limit", async () => {
    const firstBot = await seedBot(handle.db, { userId });
    const second = crypto.randomUUID();
    const third = crypto.randomUUID();
    await seedActor(handle.db, second);
    await seedActor(handle.db, third);
    try {
      const secondBot = await seedBot(handle.db, { userId: second });
      const thirdBot = await seedBot(handle.db, { userId: third });
      for (let i = 0; i < 4; i++) {
        const thread = await createThread(handle.db, { userId, botId: firstBot.id });
        await createRun(handle.db, { threadId: thread.id, status: "running", initiator: "routine" });
      }
      const fields = { cron: "*/5 * * * *", timezone: "UTC", prompt: "Check", nextRunAt: new Date(now.getTime() - 120_000) };
      const allowed = await createSchedule(handle.db, { ...fields, userId: second, botId: secondBot.id });
      if (typeof allowed === "string") throw new Error(allowed);
      await worker([second, third]).sweep();
      await registry.drain();
      expect((await handle.db.select().from(scheduleFires).where(eq(scheduleFires.scheduleId, allowed.id)))[0]!.status).toBe("started");
      for (let i = 0; i < 4; i++) {
        const thread = await createThread(handle.db, { userId: second, botId: secondBot.id });
        await createRun(handle.db, { threadId: thread.id, status: "running", initiator: "routine" });
      }
      const busy = await createSchedule(handle.db, { ...fields, userId: third, botId: thirdBot.id });
      if (typeof busy === "string") throw new Error(busy);
      await worker([second, third]).sweep();
      expect((await handle.db.select().from(scheduleFires).where(eq(scheduleFires.scheduleId, busy.id)))[0]).toMatchObject({ status: "skipped", reason: "busy" });
    } finally { await registry.drain(); await deleteUsersByIds(handle.db, [second, third]); }
  });
  test("a pending interrupt records interrupt_pending", async () => {
    const { row, bot } = await scheduled();
    const run = await createRun(handle.db, { threadId: row.threadId, status: "waiting_input", initiator: "routine" });
    await handle.db.insert(messages).values({ id: "anchor", threadId: row.threadId, role: "assistant", content: {}, runId: run.id });
    await insertInterrupt(handle.db, { userId, botId: bot.id, threadId: row.threadId, runId: run.id, kind: "remote_approval", origin: "remote", remoteInterruptId: "remote", reason: "tool_call", toolCallId: "call", anchorMessageId: "anchor", effectId: null, expiresAt: new Date(now.getTime() + 3_600_000) });
    expect(await handle.db.select().from(runInterrupts).where(eq(runInterrupts.threadId, row.threadId))).toHaveLength(1);
    await worker().sweep();
    expect((await handle.db.select().from(scheduleFires).where(eq(scheduleFires.scheduleId, row.id)))[0]).toMatchObject({ status: "skipped", reason: "interrupt_pending" });
  });
  test("an asked routine tool creates a normal approval and later fires are skipped", async () => {
    await askBefore(handle.db, userId, ["rename_thread"]);
    const { row } = await scheduled();
    const emulator = scriptTurns([{ response: { kind: "tool-calls", calls: [{ id: "call", name: "rename_thread", arguments: '{"title":"Renamed"}' }] } }]);
    try {
      const runtime = framesOf(emulator.runtime({ model: "emulator", timeoutMs: 5000 }));
      const routineWorker = createScheduleWorker({ db: handle.db, runs: registry, runtime, toolRegistry: createToolRegistry() }, { now: () => now, userIds: [userId] });
      await routineWorker.sweep();
      await registry.drain();
      const interrupts = await handle.db.select().from(runInterrupts).where(eq(runInterrupts.threadId, row.threadId));
      expect(interrupts).toHaveLength(1);
      expect(interrupts[0]).toMatchObject({ status: "pending", kind: "approval_required" });
      expect(interrupts[0]!.expiresAt.getTime() - interrupts[0]!.createdAt.getTime()).toBeGreaterThan(env.approvalTtlHours * 3_600_000 - 60_000);
      expect(interrupts[0]!.expiresAt.getTime() - interrupts[0]!.createdAt.getTime()).toBeLessThan(env.approvalTtlHours * 3_600_000 + 60_000);
      const audit = await handle.db.select().from(auditEvents).where(eq(auditEvents.threadId, row.threadId));
      expect(audit.some((entry) => entry.initiatorKind === "routine" && entry.decision === "ask")).toBe(true);
      now = new Date(now.getTime() + 300_000);
      await routineWorker.sweep();
      const fires = await handle.db.select().from(scheduleFires).where(eq(scheduleFires.scheduleId, row.id));
      expect(fires.some((fire) => fire.status === "skipped" && fire.reason === "interrupt_pending")).toBe(true);
      expect(emulator.requests).toHaveLength(1);
    } finally { await emulator.stop(); }
  });
  test("the per-bot limit of 50 serializes concurrent creates, and a remote bot can have routines", async () => {
    const bot = await seedBot(handle.db, { userId });
    const remote = await createBot(handle.db, { userId, name: "Remote", runtimeKind: "agui_remote", runtimeEndpointUrl: "https://example.com/" });
    const fields = { userId, botId: bot.id, cron: "*/5 * * * *", timezone: "UTC", prompt: "Check", nextRunAt: new Date(now.getTime() + 300_000) };
    expect(typeof await createSchedule(handle.db, { ...fields, botId: remote.id })).toBe("object");
    for (let i = 0; i < 49; i++) expect(typeof await createSchedule(handle.db, fields)).toBe("object");
    const results = await Promise.all([createSchedule(handle.db, fields), createSchedule(handle.db, fields)]);
    expect(results.filter((result) => result === "limit")).toHaveLength(1);
    expect(results.filter((result) => typeof result === "object")).toHaveLength(1);
  });
  test("a client cannot set the run initiator", async () => {
    const bot = await seedBot(handle.db, { userId });
    const app = createApp({ durable: false, db: handle.db, runs: registry });
    const threadId = crypto.randomUUID();
    const runId = crypto.randomUUID();
    const response = await app.request(`/api/agents/${bot.id}/runs`, {
      method: "POST", headers: { ...asUser(userId), "content-type": "application/json" },
      body: JSON.stringify({ threadId, runId, initiator: "routine", state: {}, tools: [], context: [], forwardedProps: {}, messages: [{ id: crypto.randomUUID(), role: "user", content: "Hello" }] }),
    });
    expect(response.status).toBe(200);
    await response.text();
    await registry.drain();
    expect((await handle.db.select().from(runs).where(eq(runs.threadId, threadId)))[0]!.initiator).toBe("person");
  });
  test("routes validate timing, scope ids, update and toggle schedules", async () => {
    const bot = await seedBot(handle.db, { userId });
    const other = crypto.randomUUID();
    await seedActor(handle.db, other);
    try {
      const app = createApp({ durable: false, db: handle.db, runs: registry });
      const request = (method: string, path: string, body?: unknown, actor = userId) => app.request(path, { method, headers: { ...asUser(actor), "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const body = { botId: bot.id, cron: "*/5 * * * *", timezone: "UTC", prompt: "Check" };
      expect((await request("POST", "/api/schedules", { ...body, botId: "invalid" })).status).toBe(404);
      expect((await request("POST", "/api/schedules", { ...body, cron: "61 * * * *" })).status).toBe(400);
      expect((await request("POST", "/api/schedules", { ...body, timezone: "invalid" })).status).toBe(400);
      const created = await request("POST", "/api/schedules", body);
      expect(created.status).toBe(201);
      const { schedule } = ScheduleResponseSchema.parse(await created.json());
      expect(ScheduleListResponseSchema.parse(await (await request("GET", "/api/schedules")).json()).schedules).toHaveLength(1);
      const originalNext = (await handle.db.select().from(schedules).where(eq(schedules.id, schedule.id)))[0]!.nextRunAt;
      expect((await request("POST", `/api/schedules/${schedule.id}/enable`)).status).toBe(200);
      expect((await handle.db.select().from(schedules).where(eq(schedules.id, schedule.id)))[0]!.nextRunAt).toEqual(originalNext);
      expect((await request("GET", "/api/schedules", undefined, other)).status).toBe(200);
      expect(await (await request("GET", "/api/schedules", undefined, other)).json()).toEqual({ schedules: [] });
      expect((await request("PATCH", `/api/schedules/${schedule.id}`, { prompt: "changed" }, other)).status).toBe(404);
      expect((await request("PATCH", "/api/schedules/nope", { prompt: "changed" })).status).toBe(404);
      expect((await request("PATCH", `/api/schedules/${schedule.id}`, { prompt: "changed" })).status).toBe(200);
      expect((await request("POST", `/api/schedules/${schedule.id}/disable`)).status).toBe(200);
      expect((await request("POST", `/api/schedules/${schedule.id}/enable`)).status).toBe(200);
      expect((await request("DELETE", `/api/schedules/${schedule.id}`)).status).toBe(204);
      expect((await request("DELETE", `/api/schedules/${schedule.id}`)).status).toBe(404);
    } finally { await deleteUsersByIds(handle.db, [other]); }
  });
});

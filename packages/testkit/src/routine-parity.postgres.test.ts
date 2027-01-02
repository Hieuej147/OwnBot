import { and, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { type DatabaseHandle, createDb, createSchedule, databaseUrl, deleteUsersByIds, jobOutbox, runs, scheduleFires, schedules, offerDueSchedule, claimScheduleFire, dispatchScheduleFire, loadExecutionIntent, deferEarlyRoutineWakeup } from "@ownbot/db";
import { createScheduleService } from "@ownbot/runner/services/schedules.ts";
import { nextRoutineRun } from "@ownbot/runner/services/schedule-timing.ts";
import { createApp } from "@ownbot/server";
import { asUser, seedActor } from "./harness.ts";
import { seedBot } from "@ownbot/db/test-seed";

describe.skipIf(process.env.VERIFY_DATABASE !== "1")("routine parity", () => {
  let handle: DatabaseHandle;
  let userId: string;
  beforeEach(async () => {
    handle = createDb(); userId = crypto.randomUUID();
    await seedActor(handle.db, userId);
  });
  afterEach(async () => { await deleteUsersByIds(handle.db, [userId]); await handle.close(); });
  async function fixture() {
    const bot = await seedBot(handle.db, { userId });
    const due = new Date(Date.now() - 300_000);
    const row = await createSchedule(handle.db, { userId, botId: bot.id, cron: "*/5 * * * *", timezone: "UTC", prompt: "Pinned prompt", modelId: "pinned", thinkingLevel: "high", nextRunAt: due });
    if (typeof row === "string") throw new Error(row);
    return { row, due, bot };
  }
  test("wakeup CAS rejects stale and foreign occurrences and admits once across workers", async () => {
    const { row, due } = await fixture();
    const wake = (scope: { userId: string; scheduledFor: Date }) => offerDueSchedule(handle.db, { ...scope, routineId: row.id, durable: true, minIntervalMs: 300_000, next: nextRoutineRun });
    expect(await wake({ userId: crypto.randomUUID(), scheduledFor: due })).toBeUndefined();
    expect(await wake({ userId, scheduledFor: new Date(due.getTime() - 1) })).toBeUndefined();
    await Promise.all([wake({ userId, scheduledFor: due }), wake({ userId, scheduledFor: due })]);
    const fires = await handle.db.select().from(scheduleFires).where(eq(scheduleFires.scheduleId, row.id));
    expect(fires).toHaveLength(1);
    const intent = await loadExecutionIntent(handle.db, { userId, threadId: row.threadId, runId: fires[0]!.runId! });
    expect(intent).toMatchObject({ bot: { modelId: "pinned" }, thinkingLevel: "high", userMessages: [{ text: "Pinned prompt" }] });
    await createScheduleService(handle.db).update(userId, row.id, { crons: ["0 9 * * *"], timezone: "UTC", prompt: "Edited", modelId: "new" });
    expect((await handle.db.select().from(runs).where(and(eq(runs.threadId, row.threadId), eq(runs.id, fires[0]!.runId!))))[0]?.status).toBe("queued");
    expect(await loadExecutionIntent(handle.db, { userId, threadId: row.threadId, runId: fires[0]!.runId! })).toEqual(intent);
    const jobs = await handle.db.select().from(jobOutbox).where(eq(jobOutbox.userId, userId));
    expect(jobs.filter((job) => job.operation === "enqueue").map((job) => job.job.name).sort()).toEqual(["routine.wakeup", "run.continue"]);
  });
  test("early jobs are reoffered at their original time and disabled jobs admit nothing", async () => {
    const { row } = await fixture();
    const due = new Date(Date.now() + 3_600_000);
    await handle.db.update(schedules).set({ nextRunAt: due }).where(and(eq(schedules.userId, userId), eq(schedules.id, row.id)));
    expect(await deferEarlyRoutineWakeup(handle.db, { userId, routineId: row.id, scheduledFor: due })).toBe(true);
    const [job] = await handle.db.select().from(jobOutbox).where(eq(jobOutbox.userId, userId));
    expect(job?.availableAt).toEqual(due);
    await createScheduleService(handle.db).disable(userId, row.id);
    expect(await offerDueSchedule(handle.db, { userId, routineId: row.id, scheduledFor: due, now: new Date(due.getTime() + 1), durable: true, minIntervalMs: 300_000, next: nextRoutineRun })).toBeUndefined();
  });
  test("a scoped wakeup waits for a contended routine instead of losing its occurrence", async () => {
    const { row, due } = await fixture();
    const application = `routine-cas-${crypto.randomUUID()}`;
    const url = new URL(databaseUrl()); url.searchParams.set("application_name", application);
    const other = createDb(url.href);
    // The holder keeps one of handle's connections; the observer needs its own even with one per pool.
    const monitor = createDb();
    let unlock!: () => void; const released = new Promise<void>((resolve) => { unlock = resolve; });
    let locked!: () => void; const ready = new Promise<void>((resolve) => { locked = resolve; });
    const holder = handle.db.transaction(async (tx) => {
      await tx.select().from(schedules).where(and(eq(schedules.userId, userId), eq(schedules.id, row.id))).for("update");
      locked(); await released;
    });
    await ready;
    const pending = offerDueSchedule(other.db, { userId, routineId: row.id, scheduledFor: due, durable: true, minIntervalMs: 300_000, next: nextRoutineRun });
    let monitoring = true;
    const observed = (async () => {
      while (monitoring) {
        const rows = await monitor.db.execute(sql`select 1 from pg_stat_activity where application_name = ${application} and wait_event_type = 'Lock'`);
        if (rows.length) return "blocked";
      }
      return "stopped";
    })();
    try {
      const state = await Promise.race([pending.then(() => "returned"), observed]);
      unlock(); await holder;
      expect(state).toBe("blocked");
      expect(await pending).toMatchObject({ scheduleId: row.id });
    } finally {
      monitoring = false; unlock();
      await Promise.allSettled([holder, pending, observed]); await other.close(); await monitor.close();
    }
  });
  test("HTTP only creates recurring routines and cursor pages survive new history rows", async () => {
    const { row, bot } = await fixture();
    const app = createApp({ db: handle.db });
    const headers = { ...asUser(userId), "content-type": "application/json" };
    for (const triggers of [[{ type: "delay", delaySeconds: 600 }], [{ type: "once", runAt: "2099-01-01T00:00:00Z" }]]) {
      expect((await app.request("/api/routines", { method: "POST", headers, body: JSON.stringify({ botId: bot.id, prompt: "No", triggers }) })).status).toBe(400);
    }
    const at = new Date();
    await handle.db.insert(scheduleFires).values([1, 2, 3].map((n) => ({ userId, scheduleId: row.id, scheduledFor: new Date(at.getTime() - n * 1000), status: "skipped" as const })));
    const service = createScheduleService(handle.db);
    const first = await service.fires(userId, row.id, { offset: 0, limit: 1 });
    await handle.db.insert(scheduleFires).values({ userId, scheduleId: row.id, scheduledFor: at, status: "skipped" });
    const second = await service.fires(userId, row.id, { offset: 0, limit: 2, cursor: first.nextCursor! });
    expect(second.fires).toHaveLength(2);
    expect(second.fires.some((fire) => fire.id === first.fires[0]!.id)).toBe(false);
    expect((await service.fires(userId, row.id, { offset: 0, limit: 2, cursor: crypto.randomUUID() })).fires).toEqual([]);
  });
  test("run now queues one manual run without moving the schedule, scoped to the owner", async () => {
    const { row, due, bot } = await fixture();
    const app = createApp({ db: handle.db });
    const post = (id: string, user = userId) => app.request(`/api/routines/${id}/run`, { method: "POST", headers: { ...asUser(user) } });
    const response = await post(row.id);
    expect(response.status).toBe(202);
    const body = await response.json() as { runId: string; threadId: string };
    expect(body.threadId).toBe(row.threadId);
    // A second click while the first still waits returns the same run.
    expect(await (await post(row.id)).json()).toEqual(body);
    const fires = await handle.db.select().from(scheduleFires).where(eq(scheduleFires.scheduleId, row.id));
    expect(fires).toMatchObject([{ kind: "manual", status: "pending", runId: body.runId }]);
    expect((await handle.db.select().from(runs).where(and(eq(runs.threadId, row.threadId), eq(runs.id, body.runId))))[0]).toMatchObject({ status: "queued", initiator: "routine" });
    expect(await loadExecutionIntent(handle.db, { userId, threadId: row.threadId, runId: body.runId })).toMatchObject({ bot: { id: bot.id, modelId: "pinned" }, thinkingLevel: "high", userMessages: [{ text: "Pinned prompt" }] });
    expect((await handle.db.select().from(schedules).where(eq(schedules.id, row.id)))[0]?.nextRunAt).toEqual(due);
    const jobs = await handle.db.select().from(jobOutbox).where(eq(jobOutbox.userId, userId));
    expect(jobs.filter((job) => job.operation === "enqueue" && job.job.name === "run.continue")).toHaveLength(1);

    // The manual fire is dispatched like any other.
    const claim = await claimScheduleFire(handle.db, { userId, runId: body.runId });
    if (!claim || claim === "settled") throw new Error("manual fire was not claimable");
    expect(await dispatchScheduleFire(handle.db, { claim, maxConcurrent: 8, scope: [userId], start: async () => "started" })).toEqual({ outcome: "fired" });

    const stranger = crypto.randomUUID();
    await seedActor(handle.db, stranger);
    try {
      expect(await (await post(row.id, stranger)).json()).toEqual({ error: "not_found" });
      expect((await post(row.id, stranger)).status).toBe(404);
    } finally { await deleteUsersByIds(handle.db, [stranger]); }
    expect((await post("not-a-uuid")).status).toBe(404);
    await createScheduleService(handle.db).disable(userId, row.id);
    const paused = await post(row.id);
    expect(paused.status).toBe(202);
    expect(await paused.json()).toMatchObject({ threadId: row.threadId });
    expect((await createScheduleService(handle.db).list(userId))[0]?.enabled).toBe(false);
  });
});

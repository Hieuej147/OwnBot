import { and, eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { NotificationListSchema, WorkerStatusSchema, type RoutineOutcome } from "@ownbot/contracts";
import { ROUTINE_OUTCOME_CHANNEL, createRun, createSchedule, finishRun, heartbeatWorker, listRoutineNotifications, reconcileRoutineNotifications, recordRoutineOutcome, routineNotifications, routineTasks, runs, scheduleFires, schedules, workerHeartbeats } from "@ownbot/db";
import { createScratchDatabase, migrationsFolder, type ScratchDatabase } from "@ownbot/db/migration-test-db";
import { createApp } from "@ownbot/server";
import { asUser, seedActor } from "./harness.ts";
import { seedBot } from "@ownbot/db/test-seed";

describe.skipIf(process.env.VERIFY_DATABASE !== "1")("routine notifications and owned worker queue status", () => {
  let scratch: ScratchDatabase;
  let userId: string;
  let otherId: string;
  beforeAll(async () => { scratch = await createScratchDatabase(); await migrate(scratch.handle.db, { migrationsFolder }); });
  beforeEach(async () => {
    userId = await seedActor(scratch.handle.db);
    otherId = await seedActor(scratch.handle.db);
  });
  afterAll(async () => { await scratch?.drop(); });
  const db = () => scratch.handle.db;
  async function routine(owner = userId, notify = true) {
    const bot = await seedBot(db(), { userId: owner });
    const row = await createSchedule(db(), { userId: owner, botId: bot.id, prompt: "Notify", cron: "0 9 * * *", timezone: "UTC", nextRunAt: new Date(Date.now() + 86_400_000), notify });
    if (typeof row === "string") throw new Error(row); return row;
  }
  async function fire(row: Awaited<ReturnType<typeof routine>>, status: "completed" | "failed" | "cancelled" | "waiting_input" = "completed") {
    const run = await createRun(db(), { threadId: row.threadId, initiator: "routine", status });
    await db().insert(scheduleFires).values({ userId: row.userId, scheduleId: row.id, runId: run.id, scheduledFor: new Date(), kind: "cron", status: "started" }); return run;
  }
  test("notifications survive reload, deduplicate concurrent workers, and expose owned read/unread cursor pages", async () => {
    const row = await routine(); const other = await routine(otherId); await fire(other);
    for (let n = 0; n < 3; n++) await fire(row);
    await Promise.all([reconcileRoutineNotifications(db()), reconcileRoutineNotifications(db())]);
    const app = createApp({ db: db() }); const headers = { ...asUser(userId), "content-type": "application/json" };
    const first = NotificationListSchema.parse(await (await app.request(`/api/bots/${row.botId}/notifications?limit=2`, { headers })).json());
    expect(first.notifications).toHaveLength(2); expect(first.unread).toBe(3); expect(first.nextCursor).toBeTruthy();
    const last = NotificationListSchema.parse(await (await app.request(`/api/bots/${row.botId}/notifications?limit=2&cursor=${first.nextCursor}`, { headers })).json());
    expect(last.notifications).toHaveLength(1); expect(new Set([...first.notifications, ...last.notifications].map((item) => item.id)).size).toBe(3);
    const id = first.notifications[0]!.id;
    expect((await app.request(`/api/notifications/${id}`, { method: "PATCH", headers, body: JSON.stringify({ read: true }) })).status).toBe(204);
    const reload = NotificationListSchema.parse(await (await createApp({ db: db() }).request(`/api/bots/${row.botId}/notifications`, { headers })).json()); expect(reload.unread).toBe(2);
    expect(reload.notifications.find((item) => item.id === id)?.read).toBe(true);
    for (const target of [other.botId, "nope"]) expect((await app.request(`/api/bots/${target}/notifications`, { headers })).status).toBe(404);
    const [foreign] = await db().select().from(routineNotifications).where(eq(routineNotifications.userId, otherId));
    for (const target of [foreign!.id, crypto.randomUUID(), "nope"]) expect((await app.request(`/api/notifications/${target}`, { method: "PATCH", headers, body: JSON.stringify({ read: true }) })).status).toBe(404);
  });
  test("notify false suppresses outcomes while disabled one-shot routines still notify on completion", async () => {
    const silent = await routine(userId, false); await fire(silent);
    const once = await routine(); const run = await fire(once, "failed");
    await db().update(schedules).set({ enabled: false, nextRunAt: null }).where(and(eq(schedules.userId, userId), eq(schedules.id, once.id)));
    await reconcileRoutineNotifications(db());
    expect(await db().select().from(routineNotifications).where(and(eq(routineNotifications.userId, userId), eq(routineNotifications.threadId, silent.threadId)))).toHaveLength(0);
    expect(await db().select().from(routineNotifications).where(and(eq(routineNotifications.userId, userId), eq(routineNotifications.runId, run.id)))).toHaveLength(1);
  });
  test("worker liveness expires using database time and queue counts exclude other owners", async () => {
    const row = await routine(); const other = await routine(otherId);
    await createRun(db(), { threadId: row.threadId }); await createRun(db(), { threadId: other.threadId }); await createRun(db(), { threadId: other.threadId });
    const worker = crypto.randomUUID(); await heartbeatWorker(db(), worker, true);
    const app = createApp({ db: db() }); const headers = { ...asUser(userId) };
    const read = async () => WorkerStatusSchema.parse(await (await app.request("/api/worker-status", { headers })).json());
    expect(await read()).toMatchObject({ ready: true, workers: 1, queued: 1 });
    await db().update(workerHeartbeats).set({ heartbeatAt: new Date(0) }).where(eq(workerHeartbeats.id, worker));
    expect(await read()).toMatchObject({ ready: false, workers: 0, queued: 1 });
    await heartbeatWorker(db(), worker, true); await heartbeatWorker(db(), worker, false); expect((await read()).ready).toBe(false);
    expect(await db().select().from(runs).where(eq(runs.threadId, other.threadId))).toHaveLength(2);
  });
  test("an approval continuation notifies completion through its original routine task", async () => {
    const row = await routine();
    const [task] = await db().insert(routineTasks).values({ userId, botId: row.botId, threadId: row.threadId, scheduleId: row.id, prompt: row.prompt }).returning();
    const first = await createRun(db(), { threadId: row.threadId, taskId: task!.id, status: "waiting_input", initiator: "routine" });
    await db().insert(scheduleFires).values({ userId, scheduleId: row.id, runId: first.id, scheduledFor: new Date(), kind: "cron", status: "started" });
    await reconcileRoutineNotifications(db());
    const next = await createRun(db(), { threadId: row.threadId, taskId: task!.id, status: "completed", initiator: "routine" });
    await reconcileRoutineNotifications(db());
    const rows = await db().select().from(routineNotifications).where(and(eq(routineNotifications.userId, userId), eq(routineNotifications.threadId, row.threadId)));
    expect(rows.map((item) => item.runId).sort()).toEqual([first.id, next.id].sort());
  });
  test("enabling notifications does not replay historical outcomes but an older run finishing later still notifies", async () => {
    const row = await routine(); const run = await fire(row);
    await db().update(runs).set({ createdAt: new Date(0), finishedAt: new Date(1000) }).where(and(eq(runs.threadId, row.threadId), eq(runs.id, run.id)));
    await db().update(schedules).set({ notifyAfter: new Date(2000) }).where(eq(schedules.id, row.id));
    await reconcileRoutineNotifications(db());
    expect(await db().select().from(routineNotifications).where(eq(routineNotifications.runId, run.id))).toHaveLength(0);
    await db().update(runs).set({ finishedAt: new Date(3000) }).where(and(eq(runs.threadId, row.threadId), eq(runs.id, run.id)));
    await reconcileRoutineNotifications(db());
    expect(await db().select().from(routineNotifications).where(eq(routineNotifications.runId, run.id))).toHaveLength(1);
  });

  test("a committed routine outcome wakes notification repair", async () => {
    const row = await routine();
    const run = await createRun(db(), { threadId: row.threadId, initiator: "routine", status: "running" });
    await db().insert(scheduleFires).values({ userId, scheduleId: row.id, runId: run.id, scheduledFor: new Date(), kind: "cron", status: "started" });
    let wake!: () => void;
    const woken = new Promise<void>((resolve) => { wake = resolve; });
    const subscription = await scratch.handle.listen(ROUTINE_OUTCOME_CHANNEL, wake);
    try {
      const finished = await finishRun(db(), {
        userId, threadId: row.threadId, runId: run.id, from: ["running"], to: "failed", finishedAt: new Date(),
        events: [{ runId: run.id, type: "RUN_ERROR", payload: { type: "RUN_ERROR", code: "internal" } }],
      });
      expect(finished.ok).toBe(true);
      await woken;
      await reconcileRoutineNotifications(db());
      expect(await db().select().from(routineNotifications).where(eq(routineNotifications.runId, run.id))).toHaveLength(1);
    } finally {
      await subscription.unlisten();
    }
  });

  test("routine reports keep quiet runs silent and combine two digest results", async () => {
    const row = await routine();
    await db().update(schedules).set({ notifyAfter: new Date(0) }).where(eq(schedules.id, row.id));
    const finishedAt = new Date(Date.now() - 2 * 86_400_000);
    async function report(outcome: RoutineOutcome, offset: number, to: "completed" | "failed" = "completed") {
      const run = await createRun(db(), { threadId: row.threadId, initiator: "routine", status: "running" });
      const scope = { userId, threadId: row.threadId, runId: run.id };
      await db().insert(scheduleFires).values({ userId, scheduleId: row.id, runId: run.id,
        scheduledFor: new Date(finishedAt.getTime() + offset), kind: "cron", status: "started" });
      expect(await recordRoutineOutcome(db(), scope, outcome)).toBe(true);
      expect(await finishRun(db(), { ...scope, from: ["running"], to, finishedAt, events: [] })).toMatchObject({ ok: true });
      expect(await recordRoutineOutcome(db(), scope, outcome)).toBe(false);
    }
    await report({ notify: false, urgency: "none", summary: "Nothing changed" }, 1);
    await report({ notify: true, urgency: "digest", summary: "First result" }, 2);
    await report({ notify: true, urgency: "digest", summary: "Second result" }, 3);
    await report({ notify: false, urgency: "none" }, 4, "failed");
    await Promise.all([reconcileRoutineNotifications(db()), reconcileRoutineNotifications(db())]);
    const { notifications, unread } = await listRoutineNotifications(db(), { userId, botId: row.botId, limit: 10 });
    expect(unread).toBe(2);
    expect(notifications).toHaveLength(2);
    expect(notifications.find((item) => item.outcome === "failed")).toBeDefined();
    const digest = notifications.find((item) => item.title === "Routine digest");
    expect(digest?.preview).toContain("First result");
    expect(digest?.preview).toContain("Second result");
    expect(digest?.preview).not.toContain("Nothing changed");
  });

  test("only the notification owner can confirm a routine completion proposal", async () => {
    const row = await routine();
    const run = await createRun(db(), { threadId: row.threadId, initiator: "routine", status: "running" });
    const scope = { userId, threadId: row.threadId, runId: run.id };
    await db().insert(scheduleFires).values({ userId, scheduleId: row.id, runId: run.id, scheduledFor: new Date(), kind: "cron", status: "started" });
    expect(await recordRoutineOutcome(db(), scope, { notify: true, urgency: "now", proposeDone: true, summary: "The report is ready." })).toBe(true);
    expect(await finishRun(db(), { ...scope, from: ["running"], to: "completed", finishedAt: new Date(), events: [] })).toMatchObject({ ok: true });
    await reconcileRoutineNotifications(db());
    const app = createApp({ db: db() });
    const pending = async () => NotificationListSchema.parse(await (await app.request("/api/notifications?completion=proposed_done", { headers: asUser(userId) })).json());
    const [proposal] = (await pending()).notifications;
    expect(proposal).toMatchObject({ runId: run.id, completion: "proposed_done" });
    const path = `/api/notifications/${proposal!.id}/complete`;
    expect((await app.request(path, { method: "POST", headers: asUser(otherId) })).status).toBe(404);
    expect((await pending()).notifications).toHaveLength(1);
    expect((await app.request(path, { method: "POST", headers: asUser(userId) })).status).toBe(204);
    expect((await app.request(path, { method: "POST", headers: asUser(userId) })).status).toBe(204);
    expect((await pending()).notifications).toEqual([]);
    expect((await listRoutineNotifications(db(), { userId, botId: row.botId, limit: 10 })).notifications)
      .toMatchObject([{ id: proposal!.id, completion: "done", read: true }]);
  });
});

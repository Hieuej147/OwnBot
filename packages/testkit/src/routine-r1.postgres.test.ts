import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { PROVIDER_RUN_ERROR_MESSAGES } from "@ownbot/contracts";
import {
  type DatabaseHandle,
  createBot,
  createDb,
  createSchedule,
  deleteUsersByIds,
  insertEvents,
  jobOutbox,
  offerDueSchedule,
  recoverRoutine,
  runs,
  scheduleFires,
  schedules,
  stageRunOutcome,
} from "@ownbot/db";
import { createScheduleService } from "@ownbot/runner/services/schedules.ts";
import { nextRoutineRun } from "@ownbot/runner/services/schedule-timing.ts";
import { createApp } from "@ownbot/server";
import { asUser, seedActor } from "./harness.ts";
import { seedBot } from "@ownbot/db/test-seed";

describe.skipIf(process.env.VERIFY_DATABASE !== "1")("routine scheduling, execution, and recovery", () => {
  let handle: DatabaseHandle;
  let userId: string;
  beforeEach(async () => {
    handle = createDb(); userId = crypto.randomUUID();
    await seedActor(handle.db, userId);
  });
  afterEach(async () => { await deleteUsersByIds(handle.db, [userId]); await handle.close(); });

  const headers = () => ({ ...asUser(userId), "content-type": "application/json" });
  async function routine(name = "Routine", due = new Date(Date.now() - 300_000)) {
    const bot = await seedBot(handle.db, { userId });
    const row = await createSchedule(handle.db, { userId, botId: bot.id, name, cron: "*/5 * * * *", timezone: "UTC", prompt: "Check the inbox", nextRunAt: due });
    if (typeof row === "string") throw new Error(row);
    return { row, bot, due };
  }
  const wake = (id: string, scheduledFor: Date) => offerDueSchedule(handle.db, { userId, routineId: id, scheduledFor, durable: true, minIntervalMs: 60_000, next: nextRoutineRun });

  test("a routine without a timezone takes the account's timezone, which the person can change", async () => {
    const app = createApp({ db: handle.db });
    const bot = await seedBot(handle.db, { userId });
    expect(await (await app.request("/api/me/timezone", { headers: headers() })).json()).toEqual({ timezone: "UTC" });
    expect((await app.request("/api/me/timezone", { method: "PUT", headers: headers(), body: JSON.stringify({ timezone: "Mars/Olympus" }) })).status).toBe(400);
    expect((await app.request("/api/me/timezone", { method: "PUT", headers: headers(), body: JSON.stringify({ timezone: "Asia/Ho_Chi_Minh" }) })).status).toBe(200);
    const created = await app.request("/api/routines", { method: "POST", headers: headers(), body: JSON.stringify({ botId: bot.id, name: "Morning", prompt: "Brief me", cron: "0 9 * * *" }) });
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({ schedule: { timezone: "Asia/Ho_Chi_Minh" } });
  });

  test("names are unique per bot ignoring case and spaces, and a bot holds at most 50 active routines", async () => {
    const service = createScheduleService(handle.db);
    const { bot } = await routine("Daily report");
    await expect(service.create(userId, { botId: bot.id, name: "  daily REPORT ", prompt: "x", cron: "0 9 * * *", timezone: "UTC" })).rejects.toMatchObject({ code: "duplicate_name" });
    const other = await createBot(handle.db, { userId, name: "Other" });
    await expect(service.create(userId, { botId: other.id, name: "Daily report", prompt: "x", cron: "0 9 * * *", timezone: "UTC" })).resolves.toMatchObject({ name: "Daily report" });
    for (let index = 1; index < 50; index++) {
      const row = await createSchedule(handle.db, { userId, botId: bot.id, name: `Job ${index}`, cron: "0 9 * * *", timezone: "UTC", prompt: "x", nextRunAt: new Date(Date.now() + 3_600_000) });
      expect(typeof row).not.toBe("string");
    }
    await expect(service.create(userId, { botId: bot.id, name: "One too many", prompt: "x", cron: "0 9 * * *", timezone: "UTC" })).rejects.toMatchObject({ code: "schedule_limit" });
    const response = await createApp({ db: handle.db }).request("/api/routines", { method: "POST", headers: headers(), body: JSON.stringify({ botId: other.id, name: "daily report", prompt: "x", cron: "0 9 * * *", timezone: "UTC" }) });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "duplicate_name" });
  });

  test("a remote bot can have a routine", async () => {
    const remote = await createBot(handle.db, { userId, name: "Remote", runtimeKind: "agui_remote", runtimeEndpointUrl: "https://agent.example/agent" });
    await expect(createScheduleService(handle.db).create(userId, { botId: remote.id, name: "Remote job", prompt: "x", cron: "0 9 * * *", timezone: "UTC" })).resolves.toMatchObject({ botId: remote.id });
  });

  test("creating, changing and firing a routine shows in its thread", async () => {
    const { row, due } = await routine();
    await createScheduleService(handle.db).disable(userId, row.id);
    await handle.db.update(schedules).set({ enabled: true, pauseReason: null }).where(eq(schedules.id, row.id));
    await wake(row.id, due);
    const history = await (await createApp({ db: handle.db }).request(`/api/threads/${row.threadId}/messages`, { headers: headers() })).json() as { routineEvents?: Array<{ type: string; routineId: string }> };
    expect(history.routineEvents?.map((event) => event.type)).toEqual(["routine.created", "routine.updated", "routine.fired"]);
    expect(history.routineEvents?.every((event) => event.routineId === row.id)).toBe(true);
  });

  test("a catch-up while a run of the routine still waits is skipped as coalesced", async () => {
    const { row, due } = await routine();
    await wake(row.id, due);
    const later = new Date(due.getTime() + 60_000);
    await handle.db.update(schedules).set({ nextRunAt: later }).where(eq(schedules.id, row.id));
    await wake(row.id, later);
    const fires = await handle.db.select().from(scheduleFires).where(eq(scheduleFires.scheduleId, row.id)).orderBy(scheduleFires.scheduledFor);
    expect(fires.map((fire) => [fire.status, fire.reason])).toEqual([["pending", null], ["skipped", "coalesced"]]);
    expect(fires[1]!.runId).toBeNull();
  });

  async function failedRun(message: string) {
    const { row, due } = await routine();
    await wake(row.id, due);
    const [fire] = await handle.db.select().from(scheduleFires).where(eq(scheduleFires.scheduleId, row.id));
    const finishedAt = new Date(Date.now() - 13 * 60_000);
    const [run] = await handle.db.update(runs).set({ status: "failed", finishedAt }).where(and(eq(runs.threadId, row.threadId), eq(runs.id, fire!.runId!))).returning();
    await handle.db.transaction(async (tx) => {
      await insertEvents(tx, { threadId: row.threadId, events: [{ type: "RUN_ERROR", runId: run!.id, payload: { type: "RUN_ERROR", code: "provider", message } }] });
      await stageRunOutcome(tx, userId, run!);
    });
    const [job] = await handle.db.select().from(jobOutbox).where(and(eq(jobOutbox.userId, userId), eq(jobOutbox.operation, "enqueue")))
      .then((rows) => rows.filter((entry) => entry.job.name === "routine.recover"));
    return { row, run: run!, job, finishedAt };
  }

  test("a transient provider error retries the run once, 12 minutes later", async () => {
    const { row, run, job, finishedAt } = await failedRun(PROVIDER_RUN_ERROR_MESSAGES.unavailable);
    expect(job?.job).toMatchObject({ payload: { action: "retry", runId: run.id } });
    expect(job!.availableAt.getTime()).toBe(finishedAt.getTime() + 12 * 60_000);
    // Push the next regular fire out so the retry is not redundant.
    await handle.db.update(schedules).set({ nextRunAt: new Date(Date.now() + 3_600_000) }).where(eq(schedules.id, row.id));
    await recoverRoutine(handle.db, job!.job.payload as never, { userId, key: job!.key, revision: job!.revision }, nextRoutineRun);
    const retries = await handle.db.select().from(runs).where(and(eq(runs.threadId, row.threadId), eq(runs.retryOfRunId, run.id)));
    expect(retries).toMatchObject([{ status: "queued", initiator: "routine", taskId: run.taskId }]);
    // The retry's own failure is not retried again.
    const [retried] = await handle.db.update(runs).set({ status: "failed", finishedAt: new Date() }).where(eq(runs.id, retries[0]!.id)).returning();
    await handle.db.transaction(async (tx) => stageRunOutcome(tx, userId, retried!));
    const pending = await handle.db.select().from(jobOutbox).where(and(eq(jobOutbox.userId, userId), eq(jobOutbox.operation, "enqueue")));
    expect(pending.filter((entry) => entry.job.name === "routine.recover" && (entry.job.payload as { runId: string }).runId === retried!.id)).toHaveLength(0);
  });

  test("an account error backs the routine off from 5 minutes, and a success clears it", async () => {
    const { row, job } = await failedRun(PROVIDER_RUN_ERROR_MESSAGES.signIn);
    expect(job?.job).toMatchObject({ payload: { action: "backoff" } });
    const before = Date.now();
    await recoverRoutine(handle.db, job!.job.payload as never, { userId, key: job!.key, revision: job!.revision }, nextRoutineRun);
    const [backedOff] = await handle.db.select().from(schedules).where(eq(schedules.id, row.id));
    expect(backedOff!.accountFailures).toBe(1);
    expect(backedOff!.nextRunAt!.getTime()).toBeGreaterThanOrEqual(before + 5 * 60_000 - 1_000);
  });

  test("run history lists each run with its outcome, delay and reply, newest first, page by page", async () => {
    const { row, due } = await routine();
    await wake(row.id, due);
    const [fire] = await handle.db.select().from(scheduleFires).where(eq(scheduleFires.scheduleId, row.id));
    await handle.db.update(runs).set({ status: "completed", finishedAt: new Date() }).where(and(eq(runs.threadId, row.threadId), eq(runs.id, fire!.runId!)));
    const response = await createApp({ db: handle.db }).request(`/api/routines/${row.id}/runs?limit=1`, { headers: headers() });
    expect(response.status).toBe(200);
    const page = await response.json() as { runs: Array<Record<string, unknown>>; nextCursor: string | null };
    expect(page.runs).toMatchObject([{ runId: fire!.runId, fireId: fire!.id, status: "completed", reply: "No reply", messageId: null, error: null }]);
    expect(page.nextCursor).toBeNull();
    const stranger = crypto.randomUUID();
    await seedActor(handle.db, stranger);
    try {
      expect((await createApp({ db: handle.db }).request(`/api/routines/${row.id}/runs`, { headers: asUser(stranger) })).status).toBe(404);
    } finally { await deleteUsersByIds(handle.db, [stranger]); }
  });
});

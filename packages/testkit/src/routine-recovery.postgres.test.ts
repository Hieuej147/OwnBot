import { createEchoRuntime } from "./echo-runtime.ts";
import { and, eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { backgroundJobs, claimRoutineJob, claimScheduleFire, createRun, createSchedule, createThread, events, getThreadForUser, offerDueSchedule, runs, scheduleFires } from "@ownbot/db";
import { type ScratchDatabase, createScratchDatabase, migrationsFolder } from "@ownbot/db/migration-test-db";
import { recoverAtStartup } from "./legacy-recovery.ts";
import { framesOf } from "@ownbot/runner/executor/internal-runtime.ts";
import { RunRegistry } from "@ownbot/runner/executor/run-registry.ts";
import { startRun } from "@ownbot/runner/executor/run-executor.ts";
import { createScheduleWorker } from "./legacy-schedule-worker.ts";
import { nextRoutineRun } from "@ownbot/runner/services/schedule-timing.ts";
import { seedBot, seedDevUser } from "@ownbot/db/test-seed";

/**
 * A process that stopped while it held a routine fire's leases, then the next one's startup
 * (recoverAtStartup: reconcile routine jobs, then settle orphaned runs) and its schedule worker.
 * Startup touches every row of the database, so this runs on a scratch one.
 */
describe.skipIf(process.env.VERIFY_DATABASE !== "1")("routine recovery at startup (scratch database)", () => {
  let scratch: ScratchDatabase;
  beforeAll(async () => {
    scratch = await createScratchDatabase();
    await migrate(scratch.handle.db, { migrationsFolder });
  });
  afterAll(async () => { await scratch?.drop(); });

  /** A due routine whose fire, task, queued run and job are written, and a person's run cut off mid-way. */
  async function stoppedProcess() {
    const db = scratch.handle.db;
    const userId = crypto.randomUUID();
    await seedDevUser(db, { id: userId, email: `${userId}@example.com` });
    const bot = await seedBot(db, { userId });
    const now = new Date();
    const row = await createSchedule(db, { userId, botId: bot.id, cron: "*/5 * * * *", timezone: "UTC", prompt: "Check", nextRunAt: new Date(Math.floor(now.getTime() / 300_000) * 300_000) });
    if (typeof row === "string") throw new Error(row);
    await offerDueSchedule(db, { userId, minIntervalMs: 300_000, next: nextRoutineRun });
    const [fire] = await db.select().from(scheduleFires).where(eq(scheduleFires.scheduleId, row.id));
    // The process had taken the job and the fire.
    expect(await claimRoutineJob(db, { userId })).toMatchObject({ state: "claimed" });
    expect(await claimScheduleFire(db, { userId, runId: fire!.runId! })).toMatchObject({ runId: fire!.runId });
    const orphanThread = await createThread(db, { userId, botId: bot.id });
    const orphan = await createRun(db, { threadId: orphanThread.id, status: "running" });
    return { db, userId, bot, row, runId: fire!.runId!, orphan };
  }

  async function restart(db: ScratchDatabase["handle"]["db"]) {
    await recoverAtStartup(db);
    const registry = new RunRegistry({ db });
    await createScheduleWorker({ db, runs: registry, runtime: framesOf(createEchoRuntime()) }, { scratchUrl: scratch.url }).sweep();
    await registry.drain();
  }

  async function expectRanOnce(db: ScratchDatabase["handle"]["db"], threadId: string, runId: string) {
    const found = await db.select().from(runs).where(eq(runs.threadId, threadId));
    expect(found).toMatchObject([{ id: runId, status: "completed" }]);
    // Played once, and never settled as interrupted.
    const logged = await db.select().from(events).where(and(eq(events.threadId, threadId), eq(events.runId, runId))).orderBy(events.seq);
    expect(logged.filter((event) => event.type === "RUN_STARTED")).toHaveLength(1);
    expect(logged.some((event) => event.type === "RUN_ERROR")).toBe(false);
    expect((await db.select().from(scheduleFires).where(eq(scheduleFires.runId, runId)))[0]!.status).toBe("started");
    expect((await db.select().from(backgroundJobs).where(eq(backgroundJobs.runId, runId)))[0]!.finishedAt).not.toBeNull();
  }

  test("stopped after the queued run was written, holding its leases: the run executes once after the restart", async () => {
    const { db, row, runId, orphan } = await stoppedProcess();
    await restart(db);
    await expectRanOnce(db, row.threadId, runId);
    // The orphan sweep still settles a run that really died with the process.
    expect((await db.select().from(runs).where(eq(runs.id, orphan.id)))[0]!.status).toBe("failed");
  });

  test("stopped after the run was marked running, before playback: restored and executed once", async () => {
    const { db, userId, bot, row, runId } = await stoppedProcess();
    const registry = new RunRegistry({ db });
    vi.spyOn(registry, "start").mockImplementationOnce(() => { throw new Error("process stopped"); });
    const thread = await getThreadForUser(db, { userId, threadId: row.threadId });
    await expect(startRun({ db, runs: registry, runtime: framesOf(createEchoRuntime()) }, { actorId: userId, bot, thread: thread!, runId, initiator: "routine", queuedRoutine: true, userMessages: [{ id: crypto.randomUUID(), text: row.prompt }] })).rejects.toThrow("process stopped");
    expect((await db.select().from(runs).where(eq(runs.id, runId)))[0]!.status).toBe("running");
    await restart(db);
    await expectRanOnce(db, row.threadId, runId);
  });
});

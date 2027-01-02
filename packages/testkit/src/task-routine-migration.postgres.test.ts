import { and, eq, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { expect, onTestFinished, test } from "vitest";
import { botWaits, createBot, createTask, createThread, routineTasks, runs, scheduleFires, schedules, tasks, threads } from "@ownbot/db";
import { applyMigrationsBefore, createScratchDatabase, migrationsFolder } from "@ownbot/db/migration-test-db";
import { seedDevUser } from "@ownbot/db/test-seed";

test.skipIf(process.env.VERIFY_DATABASE !== "1")("retargets task routines and removes task waits while preserving accepted run scope", async () => {
  const scratch = await createScratchDatabase();
  onTestFinished(() => scratch.drop());
  await applyMigrationsBefore(scratch.handle, 197);
  const { db } = scratch.handle;
  // The seed below writes threads with the current repository code, whose rows carry changed_at (0230).
  // Give the old table that column while seeding and take it away before migrating.
  await db.execute(sql`alter table threads add column changed_at timestamptz not null default now()`);
  // No session: the sessions table at this migration predates its device_id column.
  const userId = crypto.randomUUID();
  await seedDevUser(db, { id: userId, email: `actor-${userId}@example.com` });
  const bot = await createBot(db, { userId, name: "Analyst" });
  const otherBot = await createBot(db, { userId, name: "Writer" });
  const origin = await createThread(db, { userId, botId: bot.id });
  const archived = await createThread(db, { userId, botId: bot.id });
  await db.update(threads).set({ archivedAt: new Date() }).where(and(eq(threads.userId, userId), eq(threads.id, archived.id)));
  const wrongBot = await createThread(db, { userId, botId: otherBot.id });
  const oldRoutines = [];
  for (const [index, originThread] of [origin, archived, wrongBot, undefined].entries()) {
    const task = (await createTask(db, { userId, botId: bot.id, text: "Review the inventory.", start: false }))!;
    if (originThread) {
      await db.update(tasks).set({ originThreadId: originThread.id, originThreadUserId: userId }).where(eq(tasks.id, task.id));
    }
    const [routine] = await db.insert(schedules).values({
      userId, botId: bot.id, threadId: task.threadId, name: `Inventory ${index + 1}`, prompt: "Check inventory.",
      cron: "0 9 * * *", timezone: "UTC", nextRunAt: new Date("2026-12-31T09:00:00Z"),
    }).returning();
    oldRoutines.push(routine!);
    await db.insert(botWaits).values({ userId, botId: bot.id, requestThreadId: task.threadId, requestText: "Check stock.", note: "Waiting." });
  }
  await db.insert(botWaits).values({ userId, botId: bot.id, requestThreadId: origin.id, requestText: "Check stock.", note: "Keep this wait." });

  const routine = oldRoutines[0]!;
  const runIds: string[] = [];
  for (const [index, status] of ["completed", "queued"].entries()) {
    const [task] = await db.insert(routineTasks).values({ userId, botId: bot.id, threadId: routine.threadId,
      scheduleId: routine.id, prompt: routine.prompt }).returning();
    // Raw SQL: the current schema has run columns that migration 197 predates.
    const [run] = await db.execute<{ id: string }>(sql`insert into runs (thread_id, status, initiator, task_id)
      values (${routine.threadId}, ${status === "queued" ? "queued" : "completed"}, 'routine', ${task!.id}) returning id`);
    runIds.push(run!.id);
    await db.insert(scheduleFires).values({ userId, scheduleId: routine.id, runId: run!.id,
      runThreadId: index === 0 ? null : routine.threadId, scheduledFor: new Date(Date.UTC(2026, 11, 19, index)),
      status: index === 0 ? "started" : "pending" });
  }

  await db.execute(sql`alter table threads drop column changed_at`);
  await migrate(db, { migrationsFolder });
  const retargeted = await db.select().from(schedules).where(eq(schedules.userId, userId)).orderBy(schedules.name);
  expect(retargeted[0]?.threadId).toBe(origin.id);
  for (const [index, moved] of retargeted.slice(1).entries()) {
    const [target] = await db.select().from(threads).where(and(eq(threads.userId, userId), eq(threads.id, moved.threadId)));
    expect(target).toMatchObject({ botId: bot.id, archivedAt: null });
    expect(moved.threadId).not.toBe(oldRoutines[index + 1]?.threadId);
    expect([origin.id, archived.id, wrongBot.id]).not.toContain(moved.threadId);
  }
  expect(await db.select().from(botWaits).where(eq(botWaits.userId, userId))).toMatchObject([{ requestThreadId: origin.id }]);
  expect(await db.select().from(scheduleFires).where(eq(scheduleFires.scheduleId, routine.id)).orderBy(scheduleFires.scheduledFor))
    .toMatchObject([
      { status: "started", runThreadId: routine.threadId, runId: runIds[0] },
      { status: "skipped", reason: "task_thread_retargeted", runThreadId: routine.threadId, runId: runIds[1], leaseToken: null },
    ]);
  const [cancelled] = await db.select().from(runs).where(and(eq(runs.threadId, routine.threadId), eq(runs.id, runIds[1]!)));
  expect(cancelled?.status).toBe("cancelled");
});

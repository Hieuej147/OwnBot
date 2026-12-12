import { type SQL, and, eq, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createSecretStore } from "@ownbot/adapters";
import { attachBotIntegration, botHookDeliveries, botIntegrations, claimRunLease, createRun, getRunForThreadUser, listScheduleFires, reconcileRoutineNotifications, routineNotifications, routineTasks } from "@ownbot/db";
import { type ScratchDatabase, applyMigrationsBefore, createScratchDatabase, migrationsFolder } from "@ownbot/db/migration-test-db";
import { createDbSecretRecords } from "@ownbot/runner/services/secrets.ts";

/** A thread written in the old schema: createThread writes columns added by later migrations. */
async function oldThread(db: { execute: (query: SQL) => Promise<unknown> }, userId: string, botId: string, title: string | null = null): Promise<{ id: string }> {
  const id = crypto.randomUUID();
  await db.execute(sql`insert into threads (id, user_id, bot_id, title) values (${id}, ${userId}, ${botId}, ${title})`);
  return { id };
}

describe.skipIf(process.env.VERIFY_DATABASE !== "1")("bot webhook cutover", () => {
  let scratch: ScratchDatabase;
  beforeEach(async () => { scratch = await createScratchDatabase(); await applyMigrationsBefore(scratch.handle, 53); });
  afterEach(async () => { await scratch?.drop(); });

  test("retires legacy hook sources permanently while preserving scheduled work, ownership and history data", async () => {
    const db = scratch.handle.db;
    // The pre-0070 users shape: the current schema has the sign-in columns.
    const userId = crypto.randomUUID(); await db.execute(sql`insert into users (id, email) values (${userId}, ${`${userId}@example.com`})`);
    const botId = crypto.randomUUID();
    await db.execute(sql`insert into bots (id, user_id, name, is_default) values (${botId}, ${userId}, 'Assistant', true)`);
    const records = createDbSecretRecords(db);
    // The pre-0053 shape again: today's repository also writes an audit row with later columns.
    const legacyRecords = {
      ...records,
      create: async (record: { ciphertext: string; id: string; userId: string; name: string }) => {
        const [row] = await db.execute<{ id: string; name: string; created_at: Date; updated_at: Date }>(
          sql`insert into secrets (id, user_id, name, ciphertext) values (${record.id}, ${record.userId}, ${record.name}, ${record.ciphertext}) returning id, name, created_at, updated_at`,
        );
        return { status: "created" as const, secret: { id: row!.id, name: row!.name, createdAt: new Date(row!.created_at), updatedAt: new Date(row!.updated_at) } };
      },
    };
    const secret = await createSecretStore({ records: legacyRecords, encryptionKey: "migration-test-only-passphrase-32-characters" }).put("legacy-test-secret", { userId, name: "legacy-hook" });
    const secretStore = createSecretStore({ records, encryptionKey: "migration-test-only-passphrase-32-characters" });
    const routine = { id: crypto.randomUUID(), threadId: (await oldThread(db, userId, botId)).id };
    // Write the pre-0053 shape explicitly; the current repository includes later columns.
    await db.execute(sql`insert into schedules (id, user_id, bot_id, thread_id, cron, timezone, prompt, next_run_at, triggers, webhook_enabled) values (${routine.id}, ${userId}, ${botId}, ${routine.threadId}, '0 9 * * *', 'UTC', 'Legacy', null, '[]'::jsonb, true)`);
    await db.execute(sql`update schedules set webhook_secret_id = ${secret.id}, webhook_revision = 4 where user_id = ${userId} and id = ${routine.id}`);
    const payload = { encoding: "utf8" as const, data: "private-old-payload" };
    const [oldTask] = await db.insert(routineTasks).values({ userId, botId, threadId: routine.threadId, scheduleId: routine.id, prompt: "Old accepted prompt", modelId: "old-model", untrustedPayload: payload }).returning();
    const oldRunId = crypto.randomUUID();
    await db.execute(sql`insert into runs (id, thread_id, task_id, initiator, status) values (${oldRunId}, ${routine.threadId}, ${oldTask!.id}, 'routine', 'queued')`);
    await db.execute(sql`insert into schedule_fires (user_id, schedule_id, scheduled_for, kind, status, run_id) values (${userId}, ${routine.id}, clock_timestamp(), 'webhook', 'pending', ${oldRunId})`);
    const regularThread = await oldThread(db, userId, botId);
    const [regularTask] = await db.insert(routineTasks).values({ userId, botId, threadId: regularThread.id, prompt: "Scheduled" }).returning();
    await db.execute(sql`insert into runs (id, thread_id, task_id, initiator, status) values (${oldRunId}, ${regularThread.id}, ${regularTask!.id}, 'routine', 'queued')`);
    const historicalId = crypto.randomUUID();
    await db.execute(sql`insert into runs (id, thread_id, initiator, status) values (${historicalId}, ${routine.threadId}, 'routine', 'completed')`);
    await db.execute(sql`insert into schedule_fires (user_id, schedule_id, scheduled_for, kind, status, run_id) values (${userId}, ${routine.id}, clock_timestamp() - interval '1 day', 'cron', 'started', ${historicalId})`);
    await migrate(db, { migrationsFolder });
    await reconcileRoutineNotifications(db);
    expect(await db.select().from(routineNotifications).where(eq(routineNotifications.userId, userId))).toHaveLength(0);
    const oldScope = { userId, threadId: routine.threadId, runId: oldRunId };
    const regularScope = { userId, threadId: regularThread.id, runId: oldRunId };
    expect(await getRunForThreadUser(db, oldScope)).toMatchObject({ status: "queued", stopRequestedAt: expect.any(Date) });
    expect(await getRunForThreadUser(db, regularScope)).toMatchObject({ status: "queued", stopRequestedAt: null });
    expect((await listScheduleFires(db, userId, routine.id, 0, 10))![0]).toMatchObject({ runId: oldRunId, threadId: routine.threadId, status: "skipped", reason: "source_retired" });
    expect((await db.select().from(routineTasks).where(and(eq(routineTasks.userId, userId), eq(routineTasks.id, oldTask!.id))))[0]).toMatchObject({ prompt: "Old accepted prompt", modelId: "old-model", untrustedPayload: payload });
    expect(await secretStore.load({ userId, id: secret.id })).toBe("legacy-test-secret");
    const [source] = await db.select().from(botIntegrations).where(eq(botIntegrations.userId, userId));
    expect(source).toMatchObject({ enabled: false, secretId: null });
    const deliveries = await db.select().from(botHookDeliveries).where(eq(botHookDeliveries.userId, userId));
    expect(deliveries).toHaveLength(1); expect(deliveries[0]).toMatchObject({ taskId: oldTask!.id, revision: 0 });
    const replacement = await secretStore.put("new-test-secret", { userId, name: "new-hook" });
    expect(await attachBotIntegration(db, { userId, botId, provider: "webhook", secretId: replacement.id })).toBe(true);
    const continuation = await createRun(db, { threadId: routine.threadId, taskId: oldTask!.id });
    expect(await claimRunLease(db, { userId, threadId: routine.threadId, runId: continuation.id, owner: crypto.randomUUID(), durationMs: 30_000 })).toBe("stopping");
    expect(typeof await claimRunLease(db, { ...regularScope, owner: crypto.randomUUID(), durationMs: 30_000 })).toBe("object");
    await migrate(db, { migrationsFolder });
    expect(await db.select().from(botHookDeliveries).where(eq(botHookDeliveries.userId, userId))).toHaveLength(1);
  });
});

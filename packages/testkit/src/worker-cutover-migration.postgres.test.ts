import { migrate } from "drizzle-orm/postgres-js/migrator";
import { type SQL, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { backgroundJobKey } from "@ownbot/contracts";
import { getRunForThreadUser, isCurrentBackgroundJob, jobOutbox, publishJobOutboxBatch } from "@ownbot/db";
import { type ScratchDatabase, applyMigrationsBefore, createScratchDatabase, migrationsFolder } from "@ownbot/db/migration-test-db";
import { recoverWorkerLeases } from "@ownbot/runner/executor/lease-recovery.ts";

/** A thread written in the old schema: createThread writes columns added by later migrations. */
async function oldThread(db: { execute: (query: SQL) => Promise<unknown> }, userId: string, botId: string, title: string | null = null): Promise<{ id: string }> {
  const id = crypto.randomUUID();
  await db.execute(sql`insert into threads (id, user_id, bot_id, title) values (${id}, ${userId}, ${botId}, ${title})`);
  return { id };
}

describe.skipIf(process.env.VERIFY_DATABASE !== "1")("migration from in-process runs to the leased worker", () => {
  let scratch: ScratchDatabase;
  beforeEach(async () => { scratch = await createScratchDatabase(); await applyMigrationsBefore(scratch.handle, 50); });
  afterEach(async () => { await scratch?.drop(); });

  test("fences only legacy running rows and cancels legacy queue keys without losing their desired jobs", async () => {
    const db = scratch.handle.db;
    // The pre-0070 users shape: the current schema has the sign-in columns.
    const userId = crypto.randomUUID(); await db.execute(sql`insert into users (id, email) values (${userId}, ${`${userId}@example.com`})`);
    const botId = crypto.randomUUID();
    await db.execute(sql`insert into bots (id, user_id, name, is_default) values (${botId}, ${userId}, 'Assistant', true)`);
    const thread = await oldThread(db, userId, botId);
    const legacy = { id: crypto.randomUUID() };
    await db.execute(sql`insert into runs(thread_id, id, status) values (${thread.id}, ${legacy.id}, 'running')`);
    const scope = { userId, threadId: thread.id, runId: legacy.id };
    const liveThread = await oldThread(db, userId, botId);
    const live = { id: crypto.randomUUID() };
    const liveScope = { userId, threadId: liveThread.id, runId: live.id };
    const token = { owner: crypto.randomUUID(), fence: 1 };
    await db.execute(sql`insert into runs(thread_id, id, status, lease_owner, lease_fence, lease_until) values (${liveThread.id}, ${live.id}, 'running', ${token.owner}, 1, clock_timestamp() + interval '5 minutes')`);
    const job = { name: "run.continue" as const, payload: scope };
    const oldKey = `${userId}:run.continue:${legacy.id}`;
    await db.insert(jobOutbox).values({ userId, key: oldKey, operation: "enqueue", job, revision: 7, publishedRevision: 7, availableAt: new Date() });
    await migrate(db, { migrationsFolder });
    expect(await getRunForThreadUser(db, scope)).toMatchObject({ status: "running", leaseFence: 1, leaseOwner: "00000000-0000-4000-8000-000000000050" });
    expect(await getRunForThreadUser(db, liveScope)).toMatchObject({ status: "running", leaseOwner: token.owner, leaseFence: token.fence });
    expect(await isCurrentBackgroundJob(db, { userId, key: oldKey, revision: 7 })).toBe(false);
    expect(await isCurrentBackgroundJob(db, { userId, key: backgroundJobKey(job), revision: 8 })).toBe(true);
    const publications: Array<{ operation: string; key: string }> = [];
    await publishJobOutboxBatch(db, { publish: async (item) => { publications.push({ operation: item.operation, key: item.receipt.key }); } });
    expect(publications).toEqual(expect.arrayContaining([{ operation: "cancel", key: oldKey }, { operation: "enqueue", key: backgroundJobKey(job) }]));
    expect(await recoverWorkerLeases(db, userId)).toEqual({ requeued: 0, settled: 1 });
    expect(await getRunForThreadUser(db, scope)).toMatchObject({ status: "failed" });
    expect(await getRunForThreadUser(db, liveScope)).toMatchObject({ status: "running" });
  });
});

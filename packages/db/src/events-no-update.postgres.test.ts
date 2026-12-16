import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { eq, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { createDb, type DatabaseHandle } from "./client.ts";
import {
  type ScratchDatabase,
  applyMigrationsBefore,
  createScratchDatabase,
  migrationsFolder,
} from "./migration-test-db.ts";
import { deleteThread } from "./repos/threads.ts";
import { deleteUsersByIds } from "./repos/users.ts";
import { events } from "./schema.ts";

/**
 * Migration 0019: events rows are never updated (a row-level trigger refuses every UPDATE, in
 * every session), while DELETE stays allowed so that deleting a thread still cascades to its log.
 * Checked on the migrated test database, and on a throwaway database migrated from the 0018 schema
 * with a row already in the table.
 */

const enabled = process.env.VERIFY_DATABASE === "1";
const runTag = `${process.pid}-${Date.now()}`;
/** 0000–0018: events exists, without the trigger. */
const MIGRATIONS_BEFORE_NO_UPDATE = 19;

/** SQLSTATE and message of a refused statement (drizzle wraps the postgres error in `cause`). */
async function refusal(statement: PromiseLike<unknown>): Promise<{ code?: string; message?: string }> {
  try {
    await statement;
  } catch (error) {
    const cause = (error as { cause?: { code?: string; message?: string } }).cause;
    return { code: cause?.code, message: cause?.message };
  }
  throw new Error("statement was not refused");
}

const REFUSED_UPDATE = { code: "P0001", message: "events rows are never updated: UPDATE refused" };

/** A user with a bot and a thread whose log holds two rows; returns the thread and the first row's id. */
async function seedThreadWithEvent(
  handle: DatabaseHandle,
  tag: string,
): Promise<{ userId: string; threadId: string; eventId: string }> {
  const { db } = handle;
  const userId = crypto.randomUUID();
  // Plain SQL: also runs on the 0018 schema, before columns the current schema has (users: 0070).
  await db.execute(sql`insert into users (id, email) values (${userId}, ${`events-no-update-${tag}-${runTag}@example.com`})`);
  const bot = { id: crypto.randomUUID() };
  await db.execute(sql`insert into bots (id, user_id, name) values (${bot.id}, ${userId}, 'Logged')`);
  const thread = { id: crypto.randomUUID() };
  await db.execute(sql`insert into threads (id, user_id, bot_id) values (${thread.id}, ${userId}, ${bot.id})`);
  // Plain SQL too: appendMessages writes message and thread columns added by later migrations.
  const [first] = await db.execute(sql`insert into events (thread_id, type, payload, seq) values
    (${thread.id}, 'CUSTOM', ${JSON.stringify({ type: "CUSTOM", name: "probe", value: 1 })}::jsonb, 1),
    (${thread.id}, 'CUSTOM', ${JSON.stringify({ type: "CUSTOM", name: "probe", value: 2 })}::jsonb, 2)
    returning id`) as unknown as Array<{ id: string }>;
  return { userId, threadId: thread.id, eventId: first!.id };
}

/** Every UPDATE is refused and the row is unchanged afterwards. */
async function expectNoUpdate(handle: DatabaseHandle, eventId: string): Promise<void> {
  const { db } = handle;
  const before = await db.select().from(events).where(eq(events.id, eventId));
  expect(before).toHaveLength(1);

  expect(
    await refusal(db.update(events).set({ payload: { type: "CUSTOM", name: "rewritten" } }).where(eq(events.id, eventId))),
  ).toEqual(REFUSED_UPDATE);
  expect(await refusal(db.update(events).set({ seq: 999 }).where(eq(events.id, eventId)))).toEqual(REFUSED_UPDATE);
  // A raw statement without a WHERE clause gets no further.
  expect(await refusal(db.execute(sql`update events set type = 'RAW'`))).toEqual(REFUSED_UPDATE);

  expect(await db.select().from(events).where(eq(events.id, eventId))).toEqual(before);
}

describe.skipIf(!enabled)("events rows are never updated", () => {
  let handle: DatabaseHandle;
  const userIds: string[] = [];

  beforeAll(() => {
    handle = createDb();
  });

  afterAll(async () => {
    if (!handle) return;
    await deleteUsersByIds(handle.db, userIds);
    await handle.close();
  });

  test("UPDATE is refused", async () => {
    const seeded = await seedThreadWithEvent(handle, "update");
    userIds.push(seeded.userId);
    await expectNoUpdate(handle, seeded.eventId);
  });

  test("DELETE is allowed: one row directly, and a thread's whole log by cascade", async () => {
    const { db } = handle;
    const direct = await seedThreadWithEvent(handle, "delete");
    userIds.push(direct.userId);
    expect(await db.delete(events).where(eq(events.id, direct.eventId)).returning({ id: events.id })).toEqual([
      { id: direct.eventId },
    ]);

    const cascaded = await seedThreadWithEvent(handle, "cascade");
    userIds.push(cascaded.userId);
    expect(await db.select({ id: events.id }).from(events).where(eq(events.threadId, cascaded.threadId))).toHaveLength(2);
    expect(await deleteThread(db, { threadId: cascaded.threadId, userId: cascaded.userId })).toBe(true);
    expect(await db.select({ id: events.id }).from(events).where(eq(events.threadId, cascaded.threadId))).toEqual([]);
  });
});

describe.skipIf(!enabled)("migration 0019 on a database with an existing log", () => {
  let scratch: ScratchDatabase;

  beforeAll(async () => {
    scratch = await createScratchDatabase();
    await applyMigrationsBefore(scratch.handle, MIGRATIONS_BEFORE_NO_UPDATE);
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  test("an existing row is kept as is and can no longer be updated", async () => {
    const { db } = scratch.handle;
    const seeded = await seedThreadWithEvent(scratch.handle, "migrated");
    // Before 0019 an UPDATE still goes through (the trigger is what this migration adds).
    await db.update(events).set({ type: "CUSTOM" }).where(eq(events.id, seeded.eventId));
    // Compare the columns present before 0019 even when later migrations add to the event schema.
    const columns = { id: events.id, threadId: events.threadId, runId: events.runId,
      type: events.type, payload: events.payload, seq: events.seq, createdAt: events.createdAt };
    const before = await db.select(columns).from(events).where(eq(events.id, seeded.eventId));

    await migrate(db, { migrationsFolder });

    expect(await db.select(columns).from(events).where(eq(events.id, seeded.eventId))).toEqual(before);
    await expectNoUpdate(scratch.handle, seeded.eventId);
  });
});

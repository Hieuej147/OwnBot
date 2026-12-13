import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { eq, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import type { DatabaseHandle } from "./client.ts";
import {
  type ScratchDatabase,
  applyMigrationsBefore,
  createScratchDatabase,
  applyMigrationsThrough,
  migrationsFolder,
} from "./migration-test-db.ts";
import { bots, threads, users } from "./schema.ts";

/**
 * Migrations 0003 + 0004 make "a thread's bot belongs to the thread's user" a database rule:
 * UNIQUE bots(id, user_id) and FK threads(bot_id, user_id) → bots(id, user_id). Each describe
 * applies them to its own throwaway database holding data written under the 0002 schema.
 */

const enabled = process.env.VERIFY_DATABASE === "1";
/** 0000–0002: the schema with bots, where threads.bot_id only references bots.id. */
const MIGRATIONS_BEFORE_OWNER_FK = 3;
const OWNER_FK = "threads_bot_id_user_id_fk";

async function rejection(operation: Promise<unknown>): Promise<{ code?: string; constraint?: string }> {
  try {
    await operation;
  } catch (error) {
    // drizzle wraps the postgres.js error; the PostgresError is its cause.
    const cause = (error as { cause?: unknown }).cause ?? error;
    const { code, constraint_name } = cause as { code?: string; constraint_name?: string };
    return { code, constraint: constraint_name };
  }
  throw new Error("expected the database to reject the statement");
}

async function constraintNames(handle: DatabaseHandle): Promise<string[]> {
  const rows = await handle.db.execute<{ conname: string }>(sql`
    select conname from pg_constraint
    where conrelid in ('threads'::regclass, 'bots'::regclass)
    order by conname
  `);
  return rows.map((row) => row.conname);
}

async function seedUserWithBots(handle: DatabaseHandle, botCount: number) {
  const userId = crypto.randomUUID();
  await handle.db.execute(sql`insert into users (id, email) values (${userId}, ${`${userId}@example.com`})`);
  const botIds: string[] = [];
  for (let index = 0; index < botCount; index += 1) {
    const botId = crypto.randomUUID();
    await handle.db.execute(sql`
      insert into bots (id, user_id, name) values (${botId}, ${userId}, ${`bot ${index}`})
    `);
    botIds.push(botId);
  }
  return { userId, botIds };
}

/** A titled thread under the old schema; `title` null once a title needs a source (0023). */
async function insertThread(
  handle: DatabaseHandle,
  userId: string,
  botId: string,
  title: string | null = "old thread",
): Promise<string> {
  const threadId = crypto.randomUUID();
  await handle.db.execute(
    sql`insert into threads (id, user_id, bot_id, title) values (${threadId}, ${userId}, ${botId}, ${title})`,
  );
  return threadId;
}

describe.skipIf(!enabled)("thread bot owner FK on existing, consistent data", () => {
  let scratch: ScratchDatabase;
  let handle: DatabaseHandle;
  let a: { userId: string; botIds: string[] };
  let b: { userId: string; botIds: string[] };
  let threadA1: string;
  let threadA2: string;
  let threadB: string;

  beforeAll(async () => {
    scratch = await createScratchDatabase();
    handle = scratch.handle;
    await applyMigrationsBefore(handle, MIGRATIONS_BEFORE_OWNER_FK);

    a = await seedUserWithBots(handle, 2);
    b = await seedUserWithBots(handle, 1);
    threadA1 = await insertThread(handle, a.userId, a.botIds[0]!);
    threadA2 = await insertThread(handle, a.userId, a.botIds[1]!);
    threadB = await insertThread(handle, b.userId, b.botIds[0]!);
    await handle.db.execute(sql`
      insert into messages (id, thread_id, role, content) values ('m1', ${threadA1}, 'user', '{"text":"xin chào"}')
    `);

    // The migration replaces the bot-only foreign key with a constraint that includes the owner.
    await applyMigrationsThrough(handle, 148);
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  test("replaces the bot-only FK with the (bot_id, user_id) FK", async () => {
    const names = await constraintNames(handle);
    expect(names).toContain("bots_id_user_id_unique");
    expect(names).toContain(OWNER_FK);
    expect(names).not.toContain("threads_bot_id_bots_id_fk");
  });

  test("existing threads keep their owner, bot and messages", async () => {
    const rows = await handle.db
      .select({ id: threads.id, userId: threads.userId, botId: threads.botId, title: threads.title })
      .from(threads);
    expect(new Map(rows.map((row) => [row.id, [row.userId, row.botId, row.title]]))).toEqual(
      new Map([
        [threadA1, [a.userId, a.botIds[0], "old thread"]],
        [threadA2, [a.userId, a.botIds[1], "old thread"]],
        [threadB, [b.userId, b.botIds[0], "old thread"]],
      ]),
    );
    const [count] = await handle.db.execute<{ n: number }>(
      sql`select count(*)::int as n from messages where thread_id = ${threadA1}`,
    );
    expect(count?.n).toBe(1);
  });

  test("a new thread cannot use another user's bot", async () => {
    expect(
      await rejection(insertThread(handle, a.userId, b.botIds[0]!, null)),
    ).toEqual({ code: "23503", constraint: OWNER_FK });
  });

  test("an existing thread cannot be moved to another user's bot", async () => {
    expect(
      await rejection(
        handle.db.update(threads).set({ botId: b.botIds[0]! }).where(eq(threads.id, threadA1)),
      ),
    ).toEqual({ code: "23503", constraint: OWNER_FK });
  });

  test("an existing thread cannot change owner while keeping its bot", async () => {
    expect(
      await rejection(
        handle.db.update(threads).set({ userId: b.userId }).where(eq(threads.id, threadA2)),
      ),
    ).toEqual({ code: "23503", constraint: OWNER_FK });
  });

  test("a thread can still move between bots of the same user", async () => {
    await handle.db.update(threads).set({ botId: a.botIds[1]! }).where(eq(threads.id, threadA1));
    const [row] = await handle.db.select({ botId: threads.botId }).from(threads).where(eq(threads.id, threadA1));
    expect(row?.botId).toBe(a.botIds[1]);
  });

  test("deleting a user still cascades to their bots and threads", async () => {
    const c = await seedUserWithBots(handle, 1);
    await insertThread(handle, c.userId, c.botIds[0]!, null);

    await handle.db.delete(users).where(eq(users.id, c.userId));

    expect(await handle.db.select({ id: bots.id }).from(bots).where(eq(bots.userId, c.userId))).toEqual([]);
    expect(await handle.db.select({ id: threads.id }).from(threads).where(eq(threads.userId, c.userId))).toEqual([]);
    expect(await handle.db.select({ id: threads.id }).from(threads).where(eq(threads.id, threadB))).toHaveLength(1);
  });
});

describe.skipIf(!enabled)("thread bot owner FK on data that violates it", () => {
  let scratch: ScratchDatabase;
  let handle: DatabaseHandle;
  let a: { userId: string; botIds: string[] };
  let b: { userId: string; botIds: string[] };
  let crossThread: string;
  let migrateFailure: { code?: string; constraint?: string };

  beforeAll(async () => {
    scratch = await createScratchDatabase();
    handle = scratch.handle;
    await applyMigrationsBefore(handle, MIGRATIONS_BEFORE_OWNER_FK);

    a = await seedUserWithBots(handle, 1);
    b = await seedUserWithBots(handle, 1);
    // Allowed by the 0002 schema: A's thread on B's bot.
    crossThread = await insertThread(handle, a.userId, b.botIds[0]!);

    migrateFailure = await rejection(migrate(handle.db, { migrationsFolder }));
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  test("the migration stops on the violating row", () => {
    expect(migrateFailure).toEqual({ code: "23503", constraint: OWNER_FK });
  });

  test("the violating row is neither deleted nor rewritten", async () => {
    // Named columns: the schema stopped at 0002, before columns the current schema has.
    const [row] = await handle.db
      .select({ userId: threads.userId, botId: threads.botId, title: threads.title })
      .from(threads)
      .where(eq(threads.id, crossThread));
    expect(row).toMatchObject({ userId: a.userId, botId: b.botIds[0], title: "old thread" });
  });

  test("nothing from 0003/0004 is applied or recorded", async () => {
    const names = await constraintNames(handle);
    expect(names).toContain("threads_bot_id_bots_id_fk");
    expect(names).not.toContain("bots_id_user_id_unique");
    expect(names).not.toContain(OWNER_FK);

    const [recorded] = await handle.db.execute<{ n: number }>(
      sql`select count(*)::int as n from drizzle.__drizzle_migrations`,
    );
    expect(recorded?.n).toBe(MIGRATIONS_BEFORE_OWNER_FK);
  });
});

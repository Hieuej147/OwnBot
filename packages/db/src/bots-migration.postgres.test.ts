import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { eq, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import type { DatabaseHandle } from "./client.ts";
import {
  type ScratchDatabase,
  applyMigrationsBefore,
  createScratchDatabase,
  migrationsFolder,
} from "./migration-test-db.ts";
import { loadMessages } from "./repos/messages.ts";
import { bots, threads } from "./schema.ts";
import { SEED_BOT_INSTRUCTIONS, SEED_BOT_NAME, seedBot } from "./test-seed.ts";

/**
 * Applies the bots migration to a database that already holds data under the old schema
 * (threads.bot_id is free text). Runs in its own throwaway database, created and dropped here:
 * the configured database is only used to issue CREATE/DROP DATABASE.
 */

const enabled = process.env.VERIFY_DATABASE === "1";
/** Migrations before the one that introduces bots: 0000 and 0001. */
const MIGRATIONS_BEFORE_BOTS = 2;

describe.skipIf(!enabled)("bots migration on a database with existing data", () => {
  let scratch: ScratchDatabase;
  let handle: DatabaseHandle;

  const userA = crypto.randomUUID();
  const userB = crypto.randomUUID();
  const userWithoutThreads = crypto.randomUUID();
  const threadA1 = crypto.randomUUID();
  const threadA2 = crypto.randomUUID();
  const threadB = crypto.randomUUID();
  let botIdTypeBefore: string | undefined;

  async function botIdColumn(): Promise<{ data_type: string; is_nullable: string } | undefined> {
    const [column] = await handle.db.execute<{ data_type: string; is_nullable: string }>(sql`
      select data_type, is_nullable from information_schema.columns
      where table_name = 'threads' and column_name = 'bot_id'
    `);
    return column;
  }

  beforeAll(async () => {
    scratch = await createScratchDatabase();
    handle = scratch.handle;
    const { db } = handle;

    // Old schema: 0000 and 0001 only, so the bots migration is pending.
    await applyMigrationsBefore(handle, MIGRATIONS_BEFORE_BOTS);

    // Data written under the old schema, with the text bot ids the app used back then.
    await db.execute(sql`
      insert into users (id, email) values
        (${userA}, 'a@example.com'),
        (${userB}, 'b@example.com'),
        (${userWithoutThreads}, 'c@example.com')
    `);
    await db.execute(sql`
      insert into threads (id, user_id, bot_id, title) values
        (${threadA1}, ${userA}, 'echo', 'A one'),
        (${threadA2}, ${userA}, 'llm', 'A two'),
        (${threadB}, ${userB}, 'some other bot', 'B one')
    `);
    await db.execute(sql`
      insert into messages (id, thread_id, parent_id, role, content, created_at) values
        ('m1', ${threadA1}, null, 'user', '{"text":"xin chào"}', now()),
        ('m2', ${threadA1}, 'm1', 'assistant', '{"text":"chào bạn"}', now() + interval '1 second'),
        ('m1', ${threadB}, null, 'user', '{"text":"hello from B"}', now())
    `);
    await db.execute(
      sql`update threads set head_message_id = 'm2' where id = ${threadA1}`,
    );

    botIdTypeBefore = (await botIdColumn())?.data_type;

    // The production path: drizzle applies every pending migration in one transaction.
    await migrate(db, { migrationsFolder });
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  test("the data was written under the old schema, where bot_id was free text", () => {
    expect(botIdTypeBefore).toBe("text");
  });

  test("every existing user gets exactly one Assistant bot, kept as a normal bot after 0132", async () => {
    for (const userId of [userA, userB, userWithoutThreads]) {
      const rows = await handle.db.select().from(bots).where(eq(bots.userId, userId));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        name: SEED_BOT_NAME,
        instructions: SEED_BOT_INSTRUCTIONS,
        archivedAt: null,
      });
    }
  });

  test("0132 drops the default flag and its index; no bot is default any more", async () => {
    const columns = await handle.db.execute(sql`
      select 1 from information_schema.columns where table_name = 'bots' and column_name = 'is_default'
    `);
    const indexes = await handle.db.execute(sql`select 1 from pg_indexes where indexname = 'bots_user_id_default_unique'`);
    expect(columns).toHaveLength(0);
    expect(indexes).toHaveLength(0);
  });

  test("every existing thread references its owner's Assistant, whatever text bot_id it had", async () => {
    const assistantA = await seedBot(handle.db, { userId: userA });
    const assistantB = await seedBot(handle.db, { userId: userB });
    expect(assistantA.id).not.toBe(assistantB.id);

    const rows = await handle.db.select().from(threads);
    const botByThread = new Map(rows.map((row) => [row.id, row.botId]));
    expect(botByThread).toEqual(
      new Map([
        [threadA1, assistantA.id],
        [threadA2, assistantA.id],
        [threadB, assistantB.id],
      ]),
    );
    // Titles and head pointers are untouched.
    expect(rows.find((row) => row.id === threadA1)).toMatchObject({
      title: "A one",
      headMessageId: "m2",
    });
  });

  test("threads.bot_id is a NOT NULL uuid with a foreign key to bots", async () => {
    expect(await botIdColumn()).toEqual({ data_type: "uuid", is_nullable: "NO" });

    await expect(
      handle.db.insert(threads).values({ userId: userA, botId: crypto.randomUUID() }),
    ).rejects.toThrow();
  });

  test("messages written before the migration still load, per owner", async () => {
    const a = await loadMessages(handle.db, { threadId: threadA1, userId: userA });
    expect(a.map((row) => [row.id, row.role, row.content])).toEqual([
      ["m1", "user", { text: "xin chào" }],
      ["m2", "assistant", { text: "chào bạn" }],
    ]);

    const b = await loadMessages(handle.db, { threadId: threadB, userId: userB });
    expect(b.map((row) => row.content)).toEqual([{ text: "hello from B" }]);

    expect(await loadMessages(handle.db, { threadId: threadA1, userId: userB })).toEqual([]);
  });

  test("seedBot after the migration reuses the migrated bot instead of adding one", async () => {
    const first = await seedBot(handle.db, { userId: userWithoutThreads });
    const second = await seedBot(handle.db, { userId: userWithoutThreads });
    expect(second.id).toBe(first.id);
    const rows = await handle.db
      .select()
      .from(bots)
      .where(eq(bots.userId, userWithoutThreads));
    expect(rows).toHaveLength(1);
  });
});

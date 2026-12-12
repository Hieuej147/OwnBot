import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import type { DatabaseHandle } from "./client.ts";
import {
  type ScratchDatabase,
  applyMigrationsBefore,
  createScratchDatabase,
  migrationsFolder,
} from "./migration-test-db.ts";
import { addReaction, listReactionCounts } from "./repos/reactions.ts";

/**
 * Migration 0006 creates message_reactions. It is applied here to a throwaway database holding
 * threads and messages written under the 0005 schema, including one message id used in two threads.
 */

const enabled = process.env.VERIFY_DATABASE === "1";
/** 0000–0005: the schema before message_reactions. */
const MIGRATIONS_BEFORE_REACTIONS = 6;
const HEART = "\u2764\uFE0F";

describe.skipIf(!enabled)("message reactions table on existing data", () => {
  let scratch: ScratchDatabase;
  let handle: DatabaseHandle;
  const userId = crypto.randomUUID();
  const botId = crypto.randomUUID();
  const threadA = crypto.randomUUID();
  const threadB = crypto.randomUUID();

  beforeAll(async () => {
    scratch = await createScratchDatabase();
    handle = scratch.handle;
    await applyMigrationsBefore(handle, MIGRATIONS_BEFORE_REACTIONS);

    const { db } = handle;
    await db.execute(sql`insert into users (id, email) values (${userId}, ${`${userId}@example.com`})`);
    await db.execute(
      sql`insert into bots (id, user_id, name, is_default) values (${botId}, ${userId}, 'Assistant', true)`,
    );
    await db.execute(sql`
      insert into threads (id, user_id, bot_id, title) values
        (${threadA}, ${userId}, ${botId}, 'a'), (${threadB}, ${userId}, ${botId}, 'b')
    `);
    await db.execute(sql`
      insert into messages (id, thread_id, role, content) values
        ('m1', ${threadA}, 'user', '{"text":"xin chào"}'),
        ('m1', ${threadB}, 'user', '{"text":"hello"}')
    `);

    await migrate(handle.db, { migrationsFolder });
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  test("creates the table with its keys and cascades", async () => {
    const constraints = await handle.db.execute<{ conname: string; definition: string }>(sql`
      select conname, pg_get_constraintdef(oid) as definition from pg_constraint
      where conrelid = 'message_reactions'::regclass order by conname
    `);
    expect(constraints.map((row) => [row.conname, row.definition])).toEqual([
      [
        "message_reactions_message_id_thread_id_fk",
        "FOREIGN KEY (message_id, thread_id) REFERENCES messages(id, thread_id) ON DELETE CASCADE",
      ],
      [
        "message_reactions_thread_id_message_id_user_id_emoji_pk",
        "PRIMARY KEY (thread_id, message_id, user_id, emoji)",
      ],
      [
        "message_reactions_user_id_users_id_fk",
        "FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE",
      ],
    ]);
  });

  test("existing messages take reactions, scoped to their own thread", async () => {
    expect(
      await addReaction(handle.db, { userId, threadId: threadA, messageId: "m1", emoji: HEART }),
    ).toBe("ok");

    expect(await listReactionCounts(handle.db, { userId, threadId: threadA })).toEqual([
      { messageId: "m1", emoji: HEART, count: 1, reacted: true },
    ]);
    expect(await listReactionCounts(handle.db, { userId, threadId: threadB })).toEqual([]);
    const [count] = await handle.db.execute<{ n: number }>(
      sql`select count(*)::int as n from messages`,
    );
    expect(count?.n).toBe(2);
  });
});

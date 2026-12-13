import { migrate } from "drizzle-orm/postgres-js/migrator";
import { sql } from "drizzle-orm";
import { expect, test } from "vitest";
import { applyMigrationsBefore, createScratchDatabase, migrationsFolder } from "./migration-test-db.ts";
import { getChatReadPosition } from "./repos/thread-read-state.ts";

test.skipIf(process.env.VERIFY_DATABASE !== "1")("backfills existing chats as read at their event position", async () => {
  const scratch = await createScratchDatabase();
  try {
    const { db } = scratch.handle;
    await applyMigrationsBefore(scratch.handle, 173);
    const userId = crypto.randomUUID();
    const botId = crypto.randomUUID();
    const threadId = crypto.randomUUID();
    await db.execute(sql`insert into users (id, email) values (${userId}, 'thread-read-upgrade@example.com')`);
    await db.execute(sql`insert into bots (id, user_id, name) values (${botId}, ${userId}, 'Sample bot')`);
    await db.execute(sql`insert into threads (id, user_id, bot_id) values (${threadId}, ${userId}, ${botId})`);
    await db.execute(sql`insert into events (thread_id, type, seq) values (${threadId}, 'RUN_FINISHED', 5)`);
    await migrate(db, { migrationsFolder });
    const [stored] = await db.execute(sql`select read_seq::int, reply_seq::int from threads where id = ${threadId} and user_id = ${userId}`);
    expect(stored).toEqual({ read_seq: 5, reply_seq: 0 });
    expect(await getChatReadPosition(db, { threadId, userId })).toEqual({
      readPosition: { seq: 0, manualUnreadSeq: 0, unread: false },
    });
  } finally {
    await scratch.drop();
  }
});

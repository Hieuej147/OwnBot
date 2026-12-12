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
import { searchMessages } from "./repos/search.ts";

/**
 * Migration 0005 adds the GIN expression index messages_search_idx. It is applied here to a
 * throwaway database holding messages written under the 0004 schema.
 */

const enabled = process.env.VERIFY_DATABASE === "1";
/** 0000–0004: the schema before the search index. */
const MIGRATIONS_BEFORE_SEARCH_INDEX = 5;

describe.skipIf(!enabled)("message search index on existing data", () => {
  let scratch: ScratchDatabase;
  let handle: DatabaseHandle;
  const userId = crypto.randomUUID();
  const botId = crypto.randomUUID();
  const threadId = crypto.randomUUID();

  beforeAll(async () => {
    scratch = await createScratchDatabase();
    handle = scratch.handle;
    await applyMigrationsBefore(handle, MIGRATIONS_BEFORE_SEARCH_INDEX);

    const { db } = handle;
    await db.execute(sql`insert into users (id, email) values (${userId}, ${`${userId}@example.com`})`);
    await db.execute(
      sql`insert into bots (id, user_id, name, is_default) values (${botId}, ${userId}, 'Assistant', true)`,
    );
    await db.execute(
      sql`insert into threads (id, user_id, bot_id, title) values (${threadId}, ${userId}, ${botId}, 'old')`,
    );
    await db.execute(sql`
      insert into messages (id, thread_id, role, content, created_at) values
        ('m1', ${threadId}, 'user', '{"text":"Xin chào, thời tiết Hà Nội thế nào?"}', '2026-01-01T00:00:00Z'),
        ('m2', ${threadId}, 'assistant', '"Legacy string content about the weather"', '2026-01-01T00:01:00Z'),
        ('m3', ${threadId}, 'assistant', '[{"type":"text","text":"array content"}]', '2026-01-01T00:02:00Z'),
        ('m4', ${threadId}, 'assistant', '{"text":null}', '2026-01-01T00:03:00Z')
    `);

    await migrate(handle.db, { migrationsFolder });
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  test("creates a GIN index over the message text", async () => {
    const [index] = await handle.db.execute<{ indexdef: string }>(
      sql`select indexdef from pg_indexes where indexname = 'messages_search_idx'`,
    );
    expect(index?.indexdef).toMatch(/USING gin \(to_tsvector\('simple'::regconfig/);
  });

  test("messages written before the migration are found, and none are changed", async () => {
    const vietnamese = await searchMessages(handle.db, { userId, query: "hà nội" });
    expect(vietnamese.map((hit) => hit.messageId)).toEqual(["m1"]);
    const legacy = await searchMessages(handle.db, { userId, query: "weather" });
    expect(legacy.map((hit) => hit.messageId)).toEqual(["m2"]);

    const rows = await handle.db.execute<{ id: string; content: unknown }>(
      sql`select id, content from messages order by id`,
    );
    expect(rows.map((row) => [row.id, row.content])).toEqual([
      ["m1", { text: "Xin chào, thời tiết Hà Nội thế nào?" }],
      ["m2", "Legacy string content about the weather"],
      ["m3", [{ type: "text", text: "array content" }]],
      ["m4", { text: null }],
    ]);
  });
});

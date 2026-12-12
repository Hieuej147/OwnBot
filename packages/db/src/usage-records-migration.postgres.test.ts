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
import { insertUsageRecord, summarizeUsage } from "./repos/usage.ts";

/**
 * Migration 0007 creates usage_records. It is applied here to a throwaway database holding users,
 * bots, threads, messages and runs written under the 0006 schema. There is no backfill: past
 * calls left no token counts to rebuild a ledger from.
 */

const enabled = process.env.VERIFY_DATABASE === "1";
/** 0000–0006: the schema before usage_records. */
const MIGRATIONS_BEFORE_USAGE = 7;

describe.skipIf(!enabled)("usage_records table on existing data", () => {
  let scratch: ScratchDatabase;
  let handle: DatabaseHandle;
  const userId = crypto.randomUUID();
  const botId = crypto.randomUUID();
  const threadId = crypto.randomUUID();
  const runId = crypto.randomUUID();

  beforeAll(async () => {
    scratch = await createScratchDatabase();
    handle = scratch.handle;
    await applyMigrationsBefore(handle, MIGRATIONS_BEFORE_USAGE);

    const { db } = handle;
    await db.execute(sql`insert into users (id, email) values (${userId}, ${`${userId}@example.com`})`);
    await db.execute(
      sql`insert into bots (id, user_id, name, is_default) values (${botId}, ${userId}, 'Assistant', true)`,
    );
    await db.execute(
      sql`insert into threads (id, user_id, bot_id, title) values (${threadId}, ${userId}, ${botId}, 'old')`,
    );
    await db.execute(sql`
      insert into messages (id, thread_id, role, content, run_id) values
        ('m1', ${threadId}, 'user', '{"text":"xin chào"}', ${runId}),
        ('m2', ${threadId}, 'assistant', '{"text":"chào bạn"}', ${runId})
    `);
    await db.execute(
      sql`insert into runs (id, thread_id, status) values (${runId}, ${threadId}, 'completed')`,
    );

    await migrate(handle.db, { migrationsFolder });
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  test("creates the table with only the user foreign key, its checks and indexes", async () => {
    const constraints = await handle.db.execute<{ conname: string; definition: string }>(sql`
      select conname, pg_get_constraintdef(oid) as definition from pg_constraint
      where conrelid = 'usage_records'::regclass order by conname
    `);
    expect(constraints.map((row) => [row.conname, row.definition])).toEqual([
      [
        "usage_records_missing_has_no_tokens_check",
        "CHECK (((NOT usage_missing) OR ((input_tokens IS NULL) AND (output_tokens IS NULL))))",
      ],
      [
        "usage_records_non_negative_check",
        "CHECK (((input_tokens >= 0) AND (output_tokens >= 0) AND (cost_usd >= (0)::numeric)))",
      ],
      ["usage_records_pkey", "PRIMARY KEY (id)"],
      ["usage_records_source_check", "CHECK ((source = ANY (ARRAY['llm_call'::text, 'run'::text])))"],
      [
        "usage_records_user_id_users_id_fk",
        "FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE",
      ],
    ]);

    const indexes = await handle.db.execute<{ indexname: string; indexdef: string }>(sql`
      select indexname, indexdef from pg_indexes where tablename = 'usage_records' order by indexname collate "C"
    `);
    expect(indexes.map((row) => row.indexdef)).toEqual([
      "CREATE UNIQUE INDEX usage_records_pkey ON public.usage_records USING btree (id)",
      "CREATE INDEX usage_records_user_id_bot_id_created_at_idx ON public.usage_records USING btree (user_id, bot_id, created_at)",
      "CREATE INDEX usage_records_user_id_created_at_idx ON public.usage_records USING btree (user_id, created_at)",
    ]);
  });

  test("existing rows are untouched; the existing user, bot, thread and run can be recorded", async () => {
    const [counts] = await handle.db.execute<{ messages: number; runs: number; usage: number }>(sql`
      select (select count(*) from messages)::int as messages, (select count(*) from runs)::int as runs,
             (select count(*) from usage_records)::int as usage
    `);
    expect(counts).toEqual({ messages: 2, runs: 1, usage: 0 });

    await insertUsageRecord(handle.db, {
      userId,
      botId,
      threadId,
      runId,
      source: "llm_call",
      provider: "openai-compatible",
      model: "emulator",
      inputTokens: 7,
      outputTokens: 3,
      costUsd: null,
      usageMissing: false,
    });
    const today = new Date().toISOString().slice(0, 10);
    const summary = await summarizeUsage(handle.db, { userId, from: today, to: today, groupBy: "bot" });
    expect(summary.groups).toEqual([
      {
        botId,
        botName: "Assistant",
        botArchived: false,
        calls: 1,
        inputTokens: 7,
        outputTokens: 3,
        costUsd: null,
        usageMissingCalls: 0,
        costUnknownCalls: 1,
      },
    ]);
  });
});

import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import type { DatabaseHandle } from "./client.ts";
import { type ScratchDatabase, applyMigrationsBefore, createScratchDatabase, migrationsFolder } from "./migration-test-db.ts";

/**
 * Migrations 0230 (threads.changed_at) and 0231 (its backfill and trigger), applied to a throwaway
 * database holding a chat written under the 0229 schema.
 */

const enabled = process.env.VERIFY_DATABASE === "1";
/** 0000–0229: the schema before the chat sync time. */
const MIGRATIONS_BEFORE_CHANGED_AT = 230;
const ACTIVE_AT = "2026-10-17T10:00:00.000Z";

describe.skipIf(!enabled)("0230 + 0231 threads.changed_at", () => {
  let scratch: ScratchDatabase;
  let handle: DatabaseHandle;
  const threadId = crypto.randomUUID();

  async function times() {
    const [row] = await handle.db.execute<{ updated_at: string; changed_at: string }>(sql`
      select to_char(updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as updated_at,
        to_char(changed_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as changed_at
      from threads where id = ${threadId}`);
    return row!;
  }

  beforeAll(async () => {
    scratch = await createScratchDatabase();
    handle = scratch.handle;
    await applyMigrationsBefore(handle, MIGRATIONS_BEFORE_CHANGED_AT);
    const userId = crypto.randomUUID();
    const botId = crypto.randomUUID();
    await handle.db.execute(sql`insert into users (id, email) values (${userId}, ${`${userId}@example.com`})`);
    await handle.db.execute(sql`insert into bots (id, user_id, name) values (${botId}, ${userId}, 'Assistant')`);
    await handle.db.execute(sql`insert into threads (id, user_id, bot_id, updated_at) values (${threadId}, ${userId}, ${botId}, ${ACTIVE_AT})`);
    await migrate(handle.db, { migrationsFolder });
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  test("an existing chat last changed when it was last active", async () => {
    expect(await times()).toEqual({ updated_at: ACTIVE_AT, changed_at: ACTIVE_AT });
  });

  test("a write to a chat list field moves changed_at and leaves updated_at; other writes move nothing", async () => {
    await handle.db.execute(sql`update threads set memory_delivered = null where id = ${threadId}`);
    expect((await times()).changed_at).toBe(ACTIVE_AT);
    await handle.db.execute(sql`update threads set title = 'Greeting', title_source = 'ai' where id = ${threadId}`);
    const after = await times();
    expect(after.updated_at).toBe(ACTIVE_AT);
    expect(after.changed_at > ACTIVE_AT).toBe(true);
  });
});

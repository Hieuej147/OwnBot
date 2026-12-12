import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { RUN_STATUSES } from "@ownbot/contracts";
import type { DatabaseHandle } from "./client.ts";
import {
  type ScratchDatabase,
  applyMigrationsBefore,
  createScratchDatabase,
  migrationsFolder,
} from "./migration-test-db.ts";

/**
 * Migration 0009 adds runs_status_check. It is applied to throwaway databases holding runs written
 * under the 0008 schema: once with every legal status (the constraint validates, rows untouched),
 * once with an unknown status (the migration fails and changes nothing).
 */

const enabled = process.env.VERIFY_DATABASE === "1";
/** 0000–0008: the schema before runs_status_check. */
const MIGRATIONS_BEFORE_CHECK = 9;

async function seedThread(handle: DatabaseHandle): Promise<string> {
  const userId = crypto.randomUUID();
  const botId = crypto.randomUUID();
  const threadId = crypto.randomUUID();
  const { db } = handle;
  await db.execute(sql`insert into users (id, email) values (${userId}, ${`${userId}@example.com`})`);
  await db.execute(
    sql`insert into bots (id, user_id, name, is_default) values (${botId}, ${userId}, 'Assistant', true)`,
  );
  await db.execute(
    sql`insert into threads (id, user_id, bot_id) values (${threadId}, ${userId}, ${botId})`,
  );
  return threadId;
}

async function runRows(handle: DatabaseHandle) {
  return handle.db.execute<{ id: string; status: string; finished_at: string | null }>(
    sql`select id, status, finished_at::text from runs order by id`,
  );
}

async function constraintDefinition(handle: DatabaseHandle) {
  const rows = await handle.db.execute<{ definition: string }>(sql`
    select pg_get_constraintdef(oid) as definition from pg_constraint
    where conrelid = 'runs'::regclass and conname = 'runs_status_check'
  `);
  return rows[0]?.definition ?? null;
}

describe.skipIf(!enabled)("runs_status_check on existing data", () => {
  let scratch: ScratchDatabase;
  let handle: DatabaseHandle;
  let rowsBefore: Awaited<ReturnType<typeof runRows>>;

  beforeAll(async () => {
    scratch = await createScratchDatabase();
    handle = scratch.handle;
    await applyMigrationsBefore(handle, MIGRATIONS_BEFORE_CHECK);
    const threadId = await seedThread(handle);
    for (const status of RUN_STATUSES) {
      await handle.db.execute(
        sql`insert into runs (thread_id, status, finished_at) values (${threadId}, ${status}, '2026-10-15T10:00:00Z')`,
      );
    }
    rowsBefore = await runRows(handle);
    await migrate(handle.db, { migrationsFolder });
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  test("adds the check with the 8 statuses", async () => {
    expect(await constraintDefinition(handle)).toBe(
      "CHECK ((status = ANY (ARRAY['queued'::text, 'leased'::text, 'running'::text, 'waiting_input'::text, 'waiting_takeover'::text, 'completed'::text, 'failed'::text, 'cancelled'::text])))",
    );
  });

  test("existing runs are untouched", async () => {
    expect(rowsBefore).toHaveLength(8);
    // Migrating to the latest version also applies 0016, which fails the run left running.
    expect(await runRows(handle)).toEqual(
      rowsBefore.map((row) => (row.status === "running" ? { ...row, status: "failed", finished_at: expect.any(String) } : row)),
    );
  });
});

describe.skipIf(!enabled)("runs_status_check with an unknown status", () => {
  let scratch: ScratchDatabase;
  let handle: DatabaseHandle;
  let rowsBefore: Awaited<ReturnType<typeof runRows>>;
  let migrationError: unknown;

  beforeAll(async () => {
    scratch = await createScratchDatabase();
    handle = scratch.handle;
    await applyMigrationsBefore(handle, MIGRATIONS_BEFORE_CHECK);
    const threadId = await seedThread(handle);
    await handle.db.execute(
      sql`insert into runs (thread_id, status) values (${threadId}, 'completed'), (${threadId}, 'paused')`,
    );
    rowsBefore = await runRows(handle);
    migrationError = await migrate(handle.db, { migrationsFolder }).then(
      () => undefined,
      (error: unknown) => error,
    );
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  test("the migration fails and leaves the rows and schema as they were", async () => {
    expect(migrationError).toBeDefined();
    expect(await constraintDefinition(handle)).toBeNull();
    expect(await runRows(handle)).toEqual(rowsBefore);
    const [applied] = await handle.db.execute<{ count: number }>(
      sql`select count(*)::int as count from drizzle.__drizzle_migrations`,
    );
    expect(applied?.count).toBe(MIGRATIONS_BEFORE_CHECK);
  });
});

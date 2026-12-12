import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { sql } from "drizzle-orm";
import { createDb, type DatabaseHandle } from "./client.ts";

/**
 * Migration 0018: events has an index on (thread_id, run_id), the filter of the query that reads a
 * run's rows on every batch write (logRunEvents).
 */

const enabled = process.env.VERIFY_DATABASE === "1";

describe.skipIf(!enabled)("events (thread_id, run_id) index", () => {
  let handle: DatabaseHandle;

  beforeAll(() => {
    handle = createDb();
  });

  afterAll(async () => {
    await handle?.close();
  });

  test("exists as a btree on (thread_id, run_id)", async () => {
    const rows = await handle.db.execute<{ indexdef: string }>(
      sql`select indexdef from pg_indexes where schemaname = 'public' and tablename = 'events' and indexname = 'events_thread_id_run_id_idx'`,
    );
    expect(rows.map((row) => row.indexdef)).toEqual([
      "CREATE INDEX events_thread_id_run_id_idx ON public.events USING btree (thread_id, run_id)",
    ]);
  });
});

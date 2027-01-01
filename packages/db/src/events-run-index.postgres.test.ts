import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { sql } from "drizzle-orm";
import { createDb, type DatabaseHandle } from "./client.ts";

const enabled = process.env.VERIFY_DATABASE === "1";

describe.skipIf(!enabled)("run event lookup index", () => {
  let handle: DatabaseHandle;

  beforeAll(() => {
    handle = createDb();
  });

  afterAll(async () => {
    await handle?.close();
  });

  test("supports reading a run's events directly in sequence order", async () => {
    const rows = await handle.db.execute<{ indexdef: string }>(
      sql`select indexdef from pg_indexes where schemaname = 'public' and tablename = 'events' and indexname = 'events_thread_id_run_id_idx'`,
    );
    expect(rows.map((row) => row.indexdef)).toEqual([
      "CREATE INDEX events_thread_id_run_id_idx ON public.events USING btree (thread_id, run_id, seq)",
    ]);
  });
});

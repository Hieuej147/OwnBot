import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { sql } from "drizzle-orm";
import type { DatabaseHandle } from "./client.ts";
import { type ScratchDatabase, applyMigrationsBefore, applyMigrationsThrough, createScratchDatabase } from "./migration-test-db.ts";

/**
 * Migrations 0036 and 0037: open reconcile flows that concurrent begins left side by side are cut down to
 * the newest of each user and toolkit, then a partial unique index keeps it that way. Other rows (verifier
 * flows, used flows) are untouched.
 */

const enabled = process.env.VERIFY_DATABASE === "1";
/** 0000–0035: the schema before the clean-up. */
const MIGRATIONS_BEFORE = 36;

type Row = { id: string; toolkit: string; state_hash: string | null; used_at: string | null };

describe.skipIf(!enabled)("one open Composio reconcile flow per user and toolkit (migrations 0036, 0037)", () => {
  let scratch: ScratchDatabase;
  let handle: DatabaseHandle;
  const user = "00000000-0000-4000-8000-0000000000c1";
  const newest = "00000000-0000-4000-8000-00000000c003";

  beforeAll(async () => {
    scratch = await createScratchDatabase();
    handle = scratch.handle;
    await applyMigrationsBefore(handle, MIGRATIONS_BEFORE);
    await handle.db.execute(sql`insert into users (id, email) values (${user}, 'c1@example.com')`);
    const row = (id: string, toolkit: string, minutesAgo: number, extra: { stateHash?: string; used?: boolean } = {}) => sql`
      insert into composio_connect_states (id, user_id, state_hash, toolkit, expires_at, used_at, created_at)
      values (${id}, ${user}, ${extra.stateHash ?? null}, ${toolkit}, now() + interval '10 minutes',
              ${extra.used ? sql`now()` : null}, now() - ${minutesAgo} * interval '1 minute')`;
    await handle.db.execute(row("00000000-0000-4000-8000-00000000c001", "gmail", 3));
    await handle.db.execute(row("00000000-0000-4000-8000-00000000c002", "gmail", 2));
    await handle.db.execute(row(newest, "gmail", 1));
    await handle.db.execute(row("00000000-0000-4000-8000-00000000c004", "github", 5));
    await handle.db.execute(row("00000000-0000-4000-8000-00000000c005", "gmail", 4, { used: true }));
    await handle.db.execute(row("00000000-0000-4000-8000-00000000c006", "gmail", 4, { stateHash: "h1" }));
    await applyMigrationsThrough(handle, MIGRATIONS_BEFORE + 2);
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  test("only the newest open flow of a toolkit stays; other toolkits, used and verifier rows are untouched", async () => {
    const rows = [...(await handle.db.execute<Row>(sql`select id, toolkit, state_hash, used_at from composio_connect_states order by id`))];
    expect(rows.map((row) => row.id)).toEqual([
      newest,
      "00000000-0000-4000-8000-00000000c004",
      "00000000-0000-4000-8000-00000000c005",
      "00000000-0000-4000-8000-00000000c006",
    ]);
  });

  test("a second open flow for the toolkit is refused from now on", async () => {
    const second = handle.db.execute(sql`
      insert into composio_connect_states (user_id, toolkit, expires_at) values (${user}, 'gmail', now() + interval '10 minutes')`);
    await expect(second).rejects.toMatchObject({ cause: { constraint_name: "composio_connect_states_open_pending_unique" } });
  });
});

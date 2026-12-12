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

/**
 * Migrations 0021–0023 add threads.title_source: the column, then every existing title becomes the
 * user's (it may have been typed by them, so it is never replaced), then the constraint that a
 * title has a source. Applied to a throwaway database holding threads written under the 0020 schema.
 * PRECHECK is the read-only SQL to run on a real database right before migrating: its count must
 * equal the rows the backfill updates.
 */

const enabled = process.env.VERIFY_DATABASE === "1";
/** 0000–0020: the schema before title_source. */
const MIGRATIONS_BEFORE_TITLE_SOURCE = 21;

const PRECHECK = "select count(*)::int as titled from threads where title is not null";

describe.skipIf(!enabled)("thread title source (migrations 0021–0023)", () => {
  let scratch: ScratchDatabase;
  let handle: DatabaseHandle;
  const userId = "00000000-0000-4000-8000-0000000000a1";
  const botId = "00000000-0000-4000-8000-0000000000b1";
  const titled = "00000000-0000-4000-8000-0000000000c1";
  const multilingual = "00000000-0000-4000-8000-0000000000c2";
  const untitled = "00000000-0000-4000-8000-0000000000c3";
  let precheck: { titled: number } | undefined;
  let before: Array<{ id: string; title: string | null; updated_at: string }>;

  beforeAll(async () => {
    scratch = await createScratchDatabase();
    handle = scratch.handle;
    await applyMigrationsBefore(handle, MIGRATIONS_BEFORE_TITLE_SOURCE);
    await handle.db.execute(sql`insert into users (id, email) values (${userId}, 'title-migration@example.com')`);
    await handle.db.execute(sql`insert into bots (id, user_id, name) values (${botId}, ${userId}, 'Assistant')`);
    await handle.db.execute(sql`
      insert into threads (id, user_id, bot_id, title) values
        (${titled}, ${userId}, ${botId}, 'Plan a trip'),
        (${multilingual}, ${userId}, ${botId}, 'Xin chào, bạn khỏe không? 😀'),
        (${untitled}, ${userId}, ${botId}, null)
    `);
    before = [
      ...(await handle.db.execute<{ id: string; title: string | null; updated_at: string }>(
        sql`select id, title, updated_at::text from threads order by id`,
      )),
    ];
    [precheck] = await handle.db.execute<{ titled: number }>(sql.raw(PRECHECK));
    await migrate(handle.db, { migrationsFolder });
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  test("every existing title becomes the user's; an untitled thread has no source", async () => {
    const after = [
      ...(await handle.db.execute<{ id: string; title: string | null; title_source: string | null; updated_at: string }>(
        sql`select id, title, title_source, updated_at::text from threads order by id`,
      )),
    ];
    expect(precheck).toEqual({ titled: 2 });
    expect(after).toEqual([
      { ...before[0], title_source: "user" },
      { ...before[1], title_source: "user" },
      { ...before[2], title_source: null },
    ]);
  });

  test("after the migrations a title without a source is refused", async () => {
    await expect(
      handle.db.execute(sql`update threads set title = 'no source' where id = ${untitled}`),
    ).rejects.toThrow();
    const [row] = await handle.db.execute<{ title: string | null }>(sql`select title from threads where id = ${untitled}`);
    expect(row?.title).toBeNull();
  });
});

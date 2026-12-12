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
import { createBot } from "./repos/bots.ts";
import { seedBot } from "./test-seed.ts";

/**
 * Migration 0008 adds bots.avatar (nullable, no backfill) and changes the bots.color default to
 * Graphite. It is applied here to a throwaway database holding bots written under the 0007 schema.
 */

const enabled = process.env.VERIFY_DATABASE === "1";
/** 0000–0007: the schema before bots.avatar. */
const MIGRATIONS_BEFORE_AVATAR = 8;

describe.skipIf(!enabled)("bots.avatar on existing data", () => {
  let scratch: ScratchDatabase;
  let handle: DatabaseHandle;
  const userId = crypto.randomUUID();
  const newUserId = crypto.randomUUID();
  const seededBotId = crypto.randomUUID();
  const coloredBotId = crypto.randomUUID();

  beforeAll(async () => {
    scratch = await createScratchDatabase();
    handle = scratch.handle;
    await applyMigrationsBefore(handle, MIGRATIONS_BEFORE_AVATAR);

    const { db } = handle;
    await db.execute(
      sql`insert into users (id, email) values (${userId}, ${`${userId}@example.com`}), (${newUserId}, ${`${newUserId}@example.com`})`,
    );
    // One bot on the old column default, one with a colour picked from the old palette.
    await db.execute(sql`
      insert into bots (id, user_id, name, is_default) values (${seededBotId}, ${userId}, 'Assistant', true)
    `);
    await db.execute(sql`
      insert into bots (id, user_id, name, color) values (${coloredBotId}, ${userId}, 'Rojo', '#dc2626')
    `);

    await migrate(handle.db, { migrationsFolder });
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  test("existing bots keep their colour and get a null avatar", async () => {
    const rows = await handle.db.execute<{ id: string; color: string; avatar: unknown }>(sql`
      select id, color, avatar from bots where user_id = ${userId} order by name
    `);
    expect(rows.map((row) => ({ ...row }))).toEqual([
      { id: seededBotId, color: "#6b7280", avatar: null },
      { id: coloredBotId, color: "#dc2626", avatar: null },
    ]);
  });

  test("the column is nullable jsonb and the colour default is Graphite", async () => {
    const columns = await handle.db.execute<{
      column_name: string;
      data_type: string;
      is_nullable: string;
      column_default: string | null;
    }>(sql`
      select column_name, data_type, is_nullable, column_default from information_schema.columns
      where table_name = 'bots' and column_name in ('avatar', 'color') order by column_name
    `);
    expect(columns.map((row) => ({ ...row }))).toEqual([
      { column_name: "avatar", data_type: "jsonb", is_nullable: "YES", column_default: null },
      { column_name: "color", data_type: "text", is_nullable: "NO", column_default: "'#6b6b66'::text" },
    ]);
  });

  test("a new bot and a new default bot get #6b6b66 and no avatar", async () => {
    const created = await createBot(handle.db, { userId, name: "Fresh" });
    expect(created).toMatchObject({ color: "#6b6b66", avatar: null });

    const assistant = await seedBot(handle.db, { userId: newUserId });
    expect(assistant).toMatchObject({ color: "#6b6b66", avatar: null });
  });

  test("a stored avatar reads back as the same object", async () => {
    const avatar = { seed: "5f2c1a", shape: "clover", face: "ovals", accessory: "sprout" } as const;
    const created = await createBot(handle.db, { userId, name: "Seeded", avatar });
    expect(created.avatar).toEqual(avatar);
  });
});

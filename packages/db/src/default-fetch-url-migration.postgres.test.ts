import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { sql } from "drizzle-orm";
import type { DatabaseHandle } from "./client.ts";
import {
  type ScratchDatabase,
  applyMigrationsBefore,
  applyMigrationsThrough,
  createScratchDatabase,
  migrationsFolder,
} from "./migration-test-db.ts";

/**
 * Migration 0028 makes fetch_url ask by default. The fixtures use the 0027 schema and include
 * a user already holding a rule with the default label,
 * one with a deny of their own. PRECHECK is the read-only SQL to run on a real database right
 * before migrating: its count must equal the rows the migration inserts.
 */

const enabled = process.env.VERIFY_DATABASE === "1";
/** 0000–0027: the schema before the fetch_url rule. */
const MIGRATIONS_BEFORE = 28;
const MIGRATION_FILE = "0028_default_fetch_url_rule.sql";
const LABEL = "default: ask before fetching";

const PRECHECK = `
select count(*)::int as rules_to_insert from users u
where not exists (
  select 1 from policy_rules r where r.user_id = u.id and r.bot_id is null and r.label = '${LABEL}')`;

type RuleRow = { user_id: string; bot_id: string | null; effect: string; match: unknown; label: string; version: string };

async function rules(handle: DatabaseHandle): Promise<RuleRow[]> {
  return [
    ...(await handle.db.execute<RuleRow>(sql`
      select user_id, bot_id, effect, match, label, xmin::text as version from policy_rules
      order by user_id, label, effect
    `)),
  ];
}

async function seedUser(handle: DatabaseHandle, id: string): Promise<string> {
  const botId = crypto.randomUUID();
  await handle.db.execute(sql`insert into users (id, email) values (${id}, ${`${id}@example.com`})`);
  await handle.db.execute(
    sql`insert into bots (id, user_id, name, is_default) values (${botId}, ${id}, 'Assistant', true)`,
  );
  return botId;
}

describe.skipIf(!enabled)("default fetch_url rule (migration 0028)", () => {
  let scratch: ScratchDatabase;
  let handle: DatabaseHandle;
  const plain = "00000000-0000-4000-8000-0000000000a1";
  const holder = "00000000-0000-4000-8000-0000000000a2";
  const denier = "00000000-0000-4000-8000-0000000000a3";
  const bots: Record<string, string> = {};
  let before: RuleRow[];
  let precheck: { rules_to_insert: number } | undefined;

  beforeAll(async () => {
    scratch = await createScratchDatabase();
    handle = scratch.handle;
    await applyMigrationsBefore(handle, MIGRATIONS_BEFORE);
    for (const id of [plain, holder, denier]) bots[id] = await seedUser(handle, id);
    // A rule with the label already (here a deny the user wrote under that name): left as is.
    await handle.db.execute(sql`
      insert into policy_rules (user_id, bot_id, effect, match, label)
      values (${holder}, null, 'deny', '{"tools":["fetch_url"]}', ${LABEL})
    `);
    // The user's own deny on every network call.
    await handle.db.execute(sql`
      insert into policy_rules (user_id, bot_id, effect, match, label)
      values (${denier}, null, 'deny', '{"intents":["fetch"]}', 'mine: no network')
    `);
    before = await rules(handle);
    [precheck] = await handle.db.execute<{ rules_to_insert: number }>(sql.raw(PRECHECK));
    await applyMigrationsThrough(handle, MIGRATIONS_BEFORE + 1);
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  test("users without the rule get it once, for all their bots; the pre-check counted the inserts", async () => {
    const after = await rules(handle);
    expect(precheck?.rules_to_insert).toBe(2);
    expect(after.length - before.length).toBe(2);
    for (const userId of [plain, denier]) {
      const added = after.filter((row) => row.user_id === userId && row.label === LABEL);
      expect(added.map(({ bot_id, effect, match }) => ({ bot_id, effect, match }))).toEqual([
        { bot_id: null, effect: "ask", match: { tools: ["fetch_url"] } },
      ]);
    }
    expect(after.filter((row) => row.user_id === holder && row.label === LABEL)).toHaveLength(1);
  });

  test("rules that existed are untouched", async () => {
    const after = await rules(handle);
    for (const row of before) expect(after).toContainEqual(row);
  });

  test("the user's own deny is still in their policy next to the new rule", async () => {
    const labels = async (userId: string) =>
      (await rules(handle)).filter((row) => row.user_id === userId && (row.bot_id === null || row.bot_id === bots[userId])).map((row) => row.label).sort();
    expect(await labels(plain)).toEqual([LABEL]);
    expect(await labels(denier)).toEqual([LABEL, "mine: no network"]);
  });

  test("a second run adds nothing", async () => {
    const snapshot = await rules(handle);
    const statements = readFileSync(join(migrationsFolder, MIGRATION_FILE), "utf8").split("--> statement-breakpoint");
    for (const statement of statements) await handle.db.execute(sql.raw(statement));
    expect(await rules(handle)).toEqual(snapshot);
    const [again] = await handle.db.execute<{ rules_to_insert: number }>(sql.raw(PRECHECK));
    expect(again?.rules_to_insert).toBe(0);
  });
});

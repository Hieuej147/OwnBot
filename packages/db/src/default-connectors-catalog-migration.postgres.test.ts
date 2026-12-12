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
 * Migration 0032 gives every existing user the default rule that lets the lazy catalog's search and
 * load wrappers run: without it they are denied by default and never offered.
 * PRECHECK is the read-only SQL to run on a real database right before migrating.
 */

const enabled = process.env.VERIFY_DATABASE === "1";
/** 0000–0031: the schema before this rule. */
const MIGRATIONS_BEFORE = 32;
const MIGRATION_FILE = "0032_default_connectors_catalog_rule.sql";
const LABEL = "default: browse connector tools";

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

describe.skipIf(!enabled)("default connectors catalog rule (migration 0032)", () => {
  let scratch: ScratchDatabase;
  let handle: DatabaseHandle;
  const plain = "00000000-0000-4000-8000-0000000000b1";
  const holder = "00000000-0000-4000-8000-0000000000b2";
  let before: RuleRow[];
  let precheck: { rules_to_insert: number } | undefined;

  beforeAll(async () => {
    scratch = await createScratchDatabase();
    handle = scratch.handle;
    await applyMigrationsBefore(handle, MIGRATIONS_BEFORE);
    for (const id of [plain, holder]) {
      await handle.db.execute(sql`insert into users (id, email) values (${id}, ${`${id}@example.com`})`);
    }
    // A rule with the label already (here a deny the user wrote under that name): left as is.
    await handle.db.execute(sql`
      insert into policy_rules (user_id, bot_id, effect, match, label)
      values (${holder}, null, 'deny', '{"tools":["connectors_search_tools"]}', ${LABEL})
    `);
    before = await rules(handle);
    [precheck] = await handle.db.execute<{ rules_to_insert: number }>(sql.raw(PRECHECK));
    await applyMigrationsThrough(handle, MIGRATIONS_BEFORE + 1);
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  test("a user without the rule gets it once, for all bots; the pre-check counted the inserts", async () => {
    const after = await rules(handle);
    expect(precheck?.rules_to_insert).toBe(1);
    expect(after.length - before.length).toBe(1);
    const added = after.filter((row) => row.user_id === plain && row.label === LABEL);
    expect(added.map(({ bot_id, effect, match }) => ({ bot_id, effect, match }))).toEqual([
      { bot_id: null, effect: "allow", match: { tools: ["connectors_search_tools", "connectors_load_tool"] } },
    ]);
  });

  test("rules that existed are untouched", async () => {
    const after = await rules(handle);
    for (const row of before) expect(after).toContainEqual(row);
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

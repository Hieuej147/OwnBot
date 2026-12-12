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
 * Migration 0045 allows listing schedules and asks before creating or cancelling them. The fixtures
 * use the 0044 schema and include a user
 * already holding a rule with one of the labels. PRECHECK is the read-only SQL to run on a real
 * database right before migrating: its count must equal the rows the migration inserts.
 */

const enabled = process.env.VERIFY_DATABASE === "1";
/** 0000–0044: the schema before the schedule tool rules. */
const MIGRATIONS_BEFORE = 45;
const MIGRATION_FILE = "0045_default_schedule_tool_rules.sql";
const LABELS = ["default: list schedules", "default: ask before scheduling", "default: ask before cancelling schedules"];

const PRECHECK = `
select count(*)::int as rules_to_insert from users u
cross join (values ${LABELS.map((label) => `('${label}')`).join(", ")}) as d(label)
where not exists (
  select 1 from policy_rules r where r.user_id = u.id and r.bot_id is null and r.label = d.label)`;

type RuleRow = { user_id: string; bot_id: string | null; effect: string; match: unknown; label: string; version: string };

async function rules(handle: DatabaseHandle): Promise<RuleRow[]> {
  return [
    ...(await handle.db.execute<RuleRow>(sql`
      select user_id, bot_id, effect, match, label, xmin::text as version from policy_rules
      order by user_id, label, effect
    `)),
  ];
}

describe.skipIf(!enabled)("default schedule tool rules (migration 0045)", () => {
  let scratch: ScratchDatabase;
  let handle: DatabaseHandle;
  const plain = "00000000-0000-4000-8000-0000000000c1";
  const holder = "00000000-0000-4000-8000-0000000000c2";
  let before: RuleRow[];
  let precheck: { rules_to_insert: number } | undefined;

  beforeAll(async () => {
    scratch = await createScratchDatabase();
    handle = scratch.handle;
    await applyMigrationsBefore(handle, MIGRATIONS_BEFORE);
    for (const id of [plain, holder]) await handle.db.execute(sql`insert into users (id, email) values (${id}, ${`${id}@example.com`})`);
    // A rule with one of the labels already (a deny the user wrote under that name): left as is.
    await handle.db.execute(sql`
      insert into policy_rules (user_id, bot_id, effect, match, label)
      values (${holder}, null, 'deny', '{"tools":["schedule_create"]}', 'default: ask before scheduling')
    `);
    before = await rules(handle);
    [precheck] = await handle.db.execute<{ rules_to_insert: number }>(sql.raw(PRECHECK));
    await applyMigrationsThrough(handle, MIGRATIONS_BEFORE + 1);
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  test("users get each missing rule once; the pre-check counted the inserts", async () => {
    const after = await rules(handle);
    expect(precheck?.rules_to_insert).toBe(5);
    expect(after.length - before.length).toBe(5);
    // What 0045 inserted, frozen: today's defaults keep only the allow (0092 removes the asks).
    const expected = [
      { bot_id: null, effect: "ask", match: { tools: ["schedule_cancel"] }, label: "default: ask before cancelling schedules" },
      { bot_id: null, effect: "ask", match: { tools: ["schedule_create"] }, label: "default: ask before scheduling" },
      { bot_id: null, effect: "allow", match: { tools: ["schedule_list"] }, label: "default: list schedules" },
    ];
    const added = (userId: string) => after.filter((row) => row.user_id === userId && LABELS.includes(row.label)).map(({ bot_id, effect, match, label }) => ({ bot_id, effect, match, label }));
    expect(added(plain)).toEqual(expected);
    expect(added(holder).find((row) => row.label === "default: ask before scheduling")?.effect).toBe("deny");
    expect(added(holder)).toHaveLength(3);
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

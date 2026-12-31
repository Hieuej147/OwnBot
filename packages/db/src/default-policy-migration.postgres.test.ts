import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import type { DatabaseHandle } from "./client.ts";
import {
  type ScratchDatabase,
  applyMigrationsBefore,
  applyMigrationsThrough,
  createScratchDatabase,
  migrationsFolder,
} from "./migration-test-db.ts";
import { DEFAULT_POLICY_RULES, ensureDefaultPolicy, loadPolicy } from "./repos/policy.ts";
import { seedDevUser } from "./test-seed.ts";

/**
 * Migration 0015 gives every existing user the default policy rules; ensureDefaultPolicy gives
 * them to new users. Applied to a throwaway database holding users written under the 0014 schema.
 * PRECHECK is the read-only SQL to run on a real database right before migrating: its count must
 * equal the rows the migration inserts.
 */

const enabled = process.env.VERIFY_DATABASE === "1";
/** 0000–0014: the schema before the default rules. */
const MIGRATIONS_BEFORE_DEFAULTS = 15;
const MIGRATION_FILE = "0015_default_policy_rules.sql";

/** The default rules as rows, in the order rules() reads them (by label). */
const asRows = (defaults: ReadonlyArray<(typeof DEFAULT_POLICY_RULES)[number]>) =>
  defaults
    .map((rule) => ({ bot_id: null, effect: rule.effect, match: rule.match, label: rule.label }))
    .sort((a, b) => a.label.localeCompare(b.label));
const EXPECTED_DEFAULTS = asRows(DEFAULT_POLICY_RULES);
/** The rules 0015 inserts; 0026 adds the remote agent rule later (its own test). */
const STEP_5_LABELS: readonly string[] = ["default: read the time", "default: ask before renaming"];
/** What 0015 inserted, frozen: today's DEFAULT_POLICY_RULES no longer seeds the ask rule (0092). */
const EXPECTED_0015 = [
  { bot_id: null, effect: "ask", match: { tools: ["rename_thread"] }, label: "default: ask before renaming" },
  { bot_id: null, effect: "allow", match: { tools: ["get_current_time"] }, label: "default: read the time" },
];

/** Pre-check: default rules the migration will insert (users × default labels they lack). */
const PRECHECK = `
select count(*)::int as rules_to_insert, count(distinct u.id)::int as users_to_seed
from users u
cross join (values ('default: read the time'), ('default: ask before renaming')) as d(label)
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

async function seedUser(handle: DatabaseHandle, id: string): Promise<string> {
  const botId = crypto.randomUUID();
  await handle.db.execute(sql`insert into users (id, email) values (${id}, ${`${id}@example.com`})`);
  await handle.db.execute(
    sql`insert into bots (id, user_id, name) values (${botId}, ${id}, 'Assistant')`,
  );
  return botId;
}

describe.skipIf(!enabled)("default policy rules (migration 0015 and ensureDefaultPolicy)", () => {
  let scratch: ScratchDatabase;
  let handle: DatabaseHandle;
  const plain = "00000000-0000-4000-8000-00000000000a";
  const own = "00000000-0000-4000-8000-00000000000b";
  const partial = "00000000-0000-4000-8000-00000000000c";
  let ownBot: string;
  let before: RuleRow[];
  /** The rules right after 0015, before any later migration. */
  let after0015: RuleRow[];
  let precheck: { rules_to_insert: number; users_to_seed: number } | undefined;
  let afterRerun: RuleRow[];
  let rerunPrecheck: { rules_to_insert: number } | undefined;

  beforeAll(async () => {
    scratch = await createScratchDatabase();
    handle = scratch.handle;
    await applyMigrationsBefore(handle, MIGRATIONS_BEFORE_DEFAULTS);
    await seedUser(handle, plain);
    ownBot = await seedUser(handle, own);
    await seedUser(handle, partial);
    // The user's own rules: one for a bot, one deny for all bots.
    await handle.db.execute(sql`
      insert into policy_rules (user_id, bot_id, effect, match, label) values
        (${own}, ${ownBot}, 'allow', '{"tools":["rename_thread"]}', 'mine: rename freely'),
        (${own}, null, 'deny', '{"intents":["write"]}', 'mine: no writes')
    `);
    // Already has one default rule (an all-bots rule with its label): only the other is added.
    await handle.db.execute(sql`
      insert into policy_rules (user_id, bot_id, effect, match, label)
      values (${partial}, null, 'allow', '{"tools":["get_current_time"]}', 'default: read the time')
    `);
    before = await rules(handle);
    [precheck] = await handle.db.execute<{ rules_to_insert: number; users_to_seed: number }>(sql.raw(PRECHECK));
    await applyMigrationsThrough(handle, MIGRATIONS_BEFORE_DEFAULTS + 1);
    after0015 = await rules(handle);
    // 0015 run a second time, before any later migration (0092 later removes its ask rule).
    const statements = readFileSync(join(migrationsFolder, MIGRATION_FILE), "utf8").split("--> statement-breakpoint");
    for (const statement of statements) await handle.db.execute(sql.raw(statement));
    afterRerun = await rules(handle);
    [rerunPrecheck] = await handle.db.execute<{ rules_to_insert: number }>(sql.raw(PRECHECK));
    await migrate(handle.db, { migrationsFolder });
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  test("every existing user has the default rules once; the pre-check counted the inserts", async () => {
    expect(precheck).toEqual({ rules_to_insert: 5, users_to_seed: 3 });
    expect(after0015.length - before.length).toBe(precheck?.rules_to_insert);

    for (const userId of [plain, own, partial]) {
      const defaults = after0015.filter((row) => row.user_id === userId && STEP_5_LABELS.includes(row.label));
      expect(defaults.map(({ bot_id, effect, match, label }) => ({ bot_id, effect, match, label }))).toEqual(
        EXPECTED_0015,
      );
    }
  });

  test("rules that existed are untouched", async () => {
    for (const row of before) expect(after0015).toContainEqual(row);
    for (const row of before) expect(await rules(handle)).toContainEqual(row);
  });

  test("the user's own rules stay next to the defaults; the seeded ask rules are gone after 0092", async () => {
    const policy = await loadPolicy(handle.db, { userId: own, botId: ownBot });
    expect(policy.personalRules.map((rule) => rule.label).sort()).toEqual(
      [
        "default: list schedules",
        "default: list local teammates",
        "default: browse connector tools",
        "default: browse tools",
        "default: dial remote agents",
        "default: read the time",
        // 0064_sandbox_tool_defaults.
        "default: list and read sandbox files",
        // 0098_default_provider_session_rule.
        "default: start provider sessions",
        // 0226_default_read_tool_result_rule.
        "default: read shortened tool results",
        "mine: no writes",
        "mine: rename freely",
      ].sort(),
    );
  });

  test("a second run adds nothing", () => {
    expect(afterRerun).toEqual(after0015);
    expect(rerunPrecheck?.rules_to_insert).toBe(0);
  });

  test("a new user gets the same rules; repeated and concurrent calls add nothing", async () => {
    const id = crypto.randomUUID();
    await seedDevUser(handle.db, { id, email: `${id}@example.com` });
    const created = (await rules(handle)).filter((row) => row.user_id === id);
    expect(created.map(({ bot_id, effect, match, label }) => ({ bot_id, effect, match, label }))).toEqual(
      EXPECTED_DEFAULTS,
    );

    await ensureDefaultPolicy(handle.db, { userId: id });
    await Promise.all([1, 2, 3].map(() => ensureDefaultPolicy(handle.db, { userId: id })));
    expect((await rules(handle)).filter((row) => row.user_id === id)).toEqual(created);

    const racing = crypto.randomUUID();
    await seedUser(handle, racing);
    await Promise.all([1, 2, 3].map(() => ensureDefaultPolicy(handle.db, { userId: racing })));
    expect((await rules(handle)).filter((row) => row.user_id === racing)).toHaveLength(DEFAULT_POLICY_RULES.length);
  });

  test("ensureDefaultPolicy for a user that does not exist writes nothing", async () => {
    const count = (await rules(handle)).length;
    await expect(ensureDefaultPolicy(handle.db, { userId: crypto.randomUUID() })).rejects.toThrow("does not exist");
    expect(await rules(handle)).toHaveLength(count);
  });
});

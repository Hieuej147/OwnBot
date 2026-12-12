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
 * Migrations 0092 and 0093 (GOV1): every tool runs unless a rule or setting says otherwise, so the
 * "ask" rules OwnBot wrote for people are removed: the default ones (0015 … 0068) and the ones
 * adding an MCP server or connecting a Composio app wrote. Only a rule exactly as it was written
 * goes; one the person changed (effect, match, bot or label) or wrote stays.
 */

const enabled = process.env.VERIFY_DATABASE === "1";
/** 0000–0091: the schema right before the removals. */
const MIGRATIONS_BEFORE = 92;
const FILES = ["0092_remove_default_ask_rules.sql", "0093_remove_connector_ask_rules.sql"];

type RuleRow = { user_id: string; bot_id: string | null; effect: string; match: unknown; label: string };

describe.skipIf(!enabled)("seeded ask rules removed (migrations 0092, 0093)", () => {
  let scratch: ScratchDatabase;
  let handle: DatabaseHandle;
  const userId = "00000000-0000-4000-8000-0000000000e1";
  const botId = "00000000-0000-4000-8000-0000000000e2";
  let after: RuleRow[];

  const rules = async () => [
    ...(await handle.db.execute<RuleRow>(sql`
      select user_id, bot_id, effect, match, label from policy_rules where user_id = ${userId} order by label, effect, bot_id nulls first
    `)),
  ];
  const rule = (label: string, effect: string, match: unknown, bot: string | null = null) =>
    sql`(${userId}, ${bot}, ${effect}, ${JSON.stringify(match)}::jsonb, ${label})`;

  /** Written as the old flows wrote them: all of these go. */
  const removed = [
    rule("default: ask before renaming", "ask", { tools: ["rename_thread"] }),
    rule("default: ask before fetching", "ask", { tools: ["fetch_url"] }),
    rule("default: ask before searching", "ask", { tools: ["web_search"] }),
    rule("default: ask before scheduling", "ask", { tools: ["schedule_create"] }),
    rule("default: ask before cancelling schedules", "ask", { tools: ["schedule_cancel"] }),
    rule("default: ask before running commands", "ask", { tools: ["run_command"] }),
    rule("default: ask before writing files", "ask", { tools: ["write_file"] }),
    rule("default: ask before starting stdio MCP servers", "ask", { tools: ["mcp_stdio_discover"] }),
    rule("mcp: ask before docs", "ask", { servers: ["docs"] }),
    rule("composio: ask before gmail", "ask", { composioToolkits: ["gmail"] }),
  ];
  /** Changed or written by the person: all of these stay. */
  const kept: RuleRow[] = [
    { user_id: userId, bot_id: null, effect: "allow", match: { tools: ["get_current_time"] }, label: "default: read the time" },
    { user_id: userId, bot_id: null, effect: "deny", match: { tools: ["fetch_url"] }, label: "default: ask before fetching" },
    { user_id: userId, bot_id: null, effect: "ask", match: { tools: ["rename_thread", "fetch_url"] }, label: "default: ask before renaming" },
    { user_id: userId, bot_id: botId, effect: "ask", match: { tools: ["web_search"] }, label: "default: ask before searching" },
    { user_id: userId, bot_id: null, effect: "ask", match: { tools: ["run_command"] }, label: "mine: ask before commands" },
    { user_id: userId, bot_id: null, effect: "ask", match: { servers: ["docs", "wiki"] }, label: "mcp: ask before docs" },
    { user_id: userId, bot_id: null, effect: "ask", match: { servers: ["wiki"] }, label: "mcp: ask before docs" },
    { user_id: userId, bot_id: null, effect: "ask", match: { composioToolkits: ["gmail"], intents: ["write"] }, label: "composio: ask before gmail" },
    { user_id: userId, bot_id: null, effect: "allow", match: { composioToolkits: ["slack"] }, label: "composio: ask before slack" },
  ];

  beforeAll(async () => {
    scratch = await createScratchDatabase();
    handle = scratch.handle;
    await applyMigrationsBefore(handle, MIGRATIONS_BEFORE);
    await handle.db.execute(sql`insert into users (id, email) values (${userId}, ${`${userId}@example.com`})`);
    await handle.db.execute(sql`insert into bots (id, user_id, name, is_default) values (${botId}, ${userId}, 'Assistant', true)`);
    const values = [...removed, ...kept.map((row) => rule(row.label, row.effect, row.match, row.bot_id))];
    await handle.db.execute(sql`insert into policy_rules (user_id, bot_id, effect, match, label) values ${sql.join(values, sql`, `)}`);
    await applyMigrationsThrough(handle, MIGRATIONS_BEFORE + FILES.length);
    after = await rules();
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  test("only the rules exactly as the old flows wrote them are removed", () => {
    const order = (rows: RuleRow[]) => [...rows].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    expect(order(after)).toEqual(order(kept));
  });

  test("a second run removes nothing more", async () => {
    for (const file of FILES) {
      for (const statement of readFileSync(join(migrationsFolder, file), "utf8").split("--> statement-breakpoint")) {
        await handle.db.execute(sql.raw(statement));
      }
    }
    expect(await rules()).toEqual(after);
  });
});

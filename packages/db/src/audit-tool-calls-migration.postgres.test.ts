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
 * Migration 0013 adds audit_events.tool_call_id and target and widens the event type and decision
 * source CHECKs. audit_events is append-only (0012), so the migration must not need to UPDATE a
 * row: applied to a throwaway database holding rows written under the 0012 schema.
 */

const enabled = process.env.VERIFY_DATABASE === "1";
/** 0000–0012: audit_events with its append-only triggers, without the tool call ID and target columns. */
const MIGRATIONS_BEFORE_TOOL_CALLS = 13;

async function auditRows(handle: DatabaseHandle) {
  return handle.db.execute<{ id: string; event_type: string; tool_call_id: string | null; target: unknown }>(
    sql`select id, event_type, tool_call_id, target from audit_events order by event_type`,
  );
}

describe.skipIf(!enabled)("migration 0013 on a database with audit rows", () => {
  let scratch: ScratchDatabase;
  let handle: DatabaseHandle;
  let before: Array<{ id: string; event_type: string }>;

  beforeAll(async () => {
    scratch = await createScratchDatabase();
    handle = scratch.handle;
    const { db } = handle;
    await applyMigrationsBefore(handle, MIGRATIONS_BEFORE_TOOL_CALLS);
    const userId = crypto.randomUUID();
    const botId = crypto.randomUUID();
    await db.execute(sql`insert into users (id, email) values (${userId}, ${`${userId}@example.com`})`);
    await db.execute(
      sql`insert into bots (id, user_id, name, is_default) values (${botId}, ${userId}, 'Assistant', true)`,
    );
    const [decided] = await db.execute<{ id: string }>(sql`
      insert into audit_events (user_id, bot_id, initiator_kind, event_type, action, intent, decision,
        decision_source, carried_out)
      values (${userId}, ${botId}, 'person', 'action.decided', 'search', 'read', 'allow', 'allow', true)
      returning id
    `);
    await db.execute(sql`
      insert into audit_events (user_id, bot_id, initiator_kind, event_type, action, intent, decision,
        decision_source, carried_out, decided_event_id, error_name)
      values (${userId}, ${botId}, 'person', 'action.failed', 'search', 'read', 'allow', 'allow', true,
        ${decided!.id}, 'TypeError')
    `);
    before = await db.execute<{ id: string; event_type: string }>(
      sql`select id, event_type from audit_events order by event_type`,
    );
    await migrate(db, { migrationsFolder });
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  test("existing rows are kept, with no tool call and an empty target", async () => {
    expect(await auditRows(handle)).toEqual(
      before.map((row) => ({ id: row.id, event_type: row.event_type, tool_call_id: null, target: {} })),
    );
  });

  test("the rows are still append-only", async () => {
    await expect(handle.db.execute(sql`update audit_events set target = '{"x":1}'`)).rejects.toMatchObject({
      cause: { code: "P0001" },
    });
    await expect(handle.db.execute(sql`delete from audit_events`)).rejects.toMatchObject({
      cause: { code: "P0001" },
    });
    expect(await auditRows(handle)).toHaveLength(2);
  });

  test("the widened CHECKs accept unknown tools and approval decisions", async () => {
    const definitions = await handle.db.execute<{ name: string; definition: string }>(sql`
      select conname as name, pg_get_constraintdef(oid) as definition from pg_constraint
      where conrelid = 'audit_events'::regclass and conname in
        ('audit_events_event_type_check', 'audit_events_decision_source_check')
      order by conname
    `);
    expect(definitions.map((row) => row.name)).toEqual([
      "audit_events_decision_source_check",
      "audit_events_event_type_check",
    ]);
    expect(definitions[0]!.definition).toContain("'unknown_tool'");
    expect(definitions[1]!.definition).toContain("'action.approved'");
    expect(definitions[1]!.definition).toContain("'action.rejected'");
  });
});

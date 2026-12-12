import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import type { DatabaseHandle } from "./client.ts";
import { type ScratchDatabase, applyMigrationsBefore, createScratchDatabase, migrationsFolder } from "./migration-test-db.ts";

/**
 * Migration 0065 adds bot_sandbox_egress (no rows: every existing bot stays off with nothing
 * allowed) and the sandbox.egress_changed audit type. Applied to a throwaway database holding two
 * owners' bots and audit rows written under the 0064 schema.
 */
const enabled = process.env.VERIFY_DATABASE === "1";
/** 0000–0064: the schema before bot_sandbox_egress. */
const MIGRATIONS_BEFORE_EGRESS = 65;

describe.skipIf(!enabled)("bot_sandbox_egress on existing data", () => {
  let scratch: ScratchDatabase;
  let handle: DatabaseHandle;
  const userA = crypto.randomUUID();
  const userB = crypto.randomUUID();
  const botA = crypto.randomUUID();
  const botB = crypto.randomUUID();

  beforeAll(async () => {
    scratch = await createScratchDatabase();
    handle = scratch.handle;
    await applyMigrationsBefore(handle, MIGRATIONS_BEFORE_EGRESS);
    const { db } = handle;
    await db.execute(sql`insert into users (id, email) values (${userA}, ${`${userA}@example.com`}), (${userB}, ${`${userB}@example.com`})`);
    await db.execute(sql`insert into bots (id, user_id, name, is_default) values (${botA}, ${userA}, 'A', true), (${botB}, ${userB}, 'B', true)`);
    await db.execute(sql`
      insert into audit_events (user_id, bot_id, initiator_kind, event_type, action, intent, decision, decision_source, carried_out)
      values (${userA}, ${botA}, 'person', 'action.decided', 'read_file', 'read', 'allow', 'default', true)
    `);
    await migrate(handle.db, { migrationsFolder });
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  test("existing bots have no row (off, nothing allowed) and existing audit rows are kept", async () => {
    expect(await handle.db.execute(sql`select * from bot_sandbox_egress`)).toHaveLength(0);
    const audits = await handle.db.execute<{ event_type: string }>(sql`select event_type from audit_events where user_id = ${userA}`);
    expect(audits.map((row) => row.event_type)).toEqual(["action.decided"]);
  });

  test("a row needs the bot of the same user, a revision >= 1 and an array of at most 128 hosts", async () => {
    const { db } = handle;
    await db.execute(sql`insert into bot_sandbox_egress (user_id, bot_id) values (${userA}, ${botA})`);
    const [row] = await db.execute<{ enabled: boolean; hosts: unknown; revision: number }>(sql`select enabled, hosts, revision from bot_sandbox_egress where bot_id = ${botA}`);
    expect({ ...row }).toEqual({ enabled: false, hosts: [], revision: 1 });

    const refused = [
      sql`insert into bot_sandbox_egress (user_id, bot_id) values (${userA}, ${botB})`,
      sql`insert into bot_sandbox_egress (user_id, bot_id, revision) values (${userB}, ${botB}, 0)`,
      sql`insert into bot_sandbox_egress (user_id, bot_id, hosts) values (${userB}, ${botB}, '{"a": 1}'::jsonb)`,
      sql`insert into bot_sandbox_egress (user_id, bot_id, hosts) values (${userB}, ${botB}, ${JSON.stringify(Array.from({ length: 129 }, (_, i) => `h${i}.example.com`))}::jsonb)`,
    ];
    for (const statement of refused) await expect(db.execute(statement)).rejects.toThrow();
  });

  test("the new audit type is accepted, and deleting the bot removes its row", async () => {
    const { db } = handle;
    await db.execute(sql`
      insert into audit_events (user_id, bot_id, initiator_kind, event_type, action, intent, decision, decision_source, carried_out, target)
      values (${userA}, ${botA}, 'person', 'sandbox.egress_changed', 'sandbox.egress_update', 'write', 'allow', 'user_request', true, '{"egressRevision":"2"}'::jsonb)
    `);
    await db.execute(sql`delete from bots where id = ${botA}`);
    expect(await db.execute(sql`select * from bot_sandbox_egress where bot_id = ${botA}`)).toHaveLength(0);
  });
});

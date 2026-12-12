import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { Db } from "./client.ts";
import { applyMigrationsBefore, createScratchDatabase, migrationsFolder, type ScratchDatabase } from "./migration-test-db.ts";
import { purgeExpiredAuditEvents } from "./repos/audit.ts";

describe.skipIf(process.env.VERIFY_DATABASE !== "1")("audit event retention", () => {
  let scratch: ScratchDatabase | undefined;
  let db: Db;
  const user = crypto.randomUUID();
  const bot = crypto.randomUUID();
  const expired = crypto.randomUUID();
  const recent = crypto.randomUUID();
  const decision = crypto.randomUUID();
  const outcome = crypto.randomUUID();

  beforeAll(async () => {
    scratch = await createScratchDatabase();
    db = scratch.handle.db;
    await applyMigrationsBefore(scratch.handle, 167);
    // Populate the append-only schema on the previous release before applying retention.
    await db.execute(sql`
      insert into audit_events (id, user_id, bot_id, initiator_kind, event_type,
        action, intent, decision, decision_source, carried_out, created_at)
      values
        (${expired}, ${user}, ${bot}, 'person', 'action.decided', 'search', 'read', 'deny', 'no_policy', false, now() - interval '40 days'),
        (${recent}, ${user}, ${bot}, 'person', 'action.decided', 'search', 'read', 'deny', 'no_policy', false, now() - interval '2 days'),
        (${decision}, ${user}, ${bot}, 'person', 'action.decided', 'search', 'read', 'allow', 'no_policy', true, now() - interval '40 days')
    `);
    await db.execute(sql`
      insert into audit_events (id, user_id, bot_id, initiator_kind, event_type,
        action, intent, decision, decision_source, carried_out, decided_event_id, created_at)
      values (${outcome}, ${user}, ${bot}, 'person', 'action.failed', 'search', 'read', 'allow', 'no_policy',
        false, ${decision}, now() - interval '3 days')
    `);
    await migrate(db, { migrationsFolder });
  });

  afterAll(async () => { await scratch?.drop(); });

  async function ids() {
    return (await db.execute<{ id: string }>(sql`select id from audit_events`)).map((row) => row.id).sort();
  }

  function refused(operation: string) {
    return { cause: { code: "P0001", message: `audit_events is append-only: ${operation} refused` } };
  }

  test("keeps existing rows until retention is invoked and refuses ad-hoc mutations", async () => {
    expect(await ids()).toEqual([expired, recent, decision, outcome].sort());
    await expect(db.execute(sql`delete from audit_events where id = ${expired}`))
      .rejects.toMatchObject(refused("DELETE"));
    await expect(db.transaction(async (tx) => {
      await tx.execute(sql`select set_config('ownbot.audit_retention_cutoff', (now() - interval '30 days')::text, true)`);
      await tx.execute(sql`delete from audit_events where id = ${expired}`);
    })).rejects.toMatchObject(refused("DELETE"));
    await expect(db.execute(sql`update audit_events set action = 'changed' where id = ${expired}`))
      .rejects.toMatchObject(refused("UPDATE"));
    await expect(db.execute(sql`truncate audit_events`)).rejects.toMatchObject(refused("TRUNCATE"));
  });

  test("purges at most 500 expired rows and preserves recent rows and their decisions", async () => {
    await db.execute(sql`
      insert into audit_events (user_id, bot_id, initiator_kind, event_type,
        action, intent, decision, decision_source, carried_out, created_at)
      select ${user}::uuid, ${bot}::uuid, 'person', 'action.decided', 'search', 'read', 'deny', 'no_policy',
        false, now() - interval '40 days'
      from generate_series(1, 500)
    `);
    const first = await purgeExpiredAuditEvents(db, 30);
    expect(first).toEqual({ count: 500, cutoff: expect.any(Date) });
    expect(await purgeExpiredAuditEvents(db, 30)).toMatchObject({ count: 1 });
    expect(await purgeExpiredAuditEvents(db, 30)).toMatchObject({ count: 0 });
    expect(await ids()).toEqual([recent, decision, outcome].sort());
    await expect(db.transaction(async (tx) => {
      expect(await purgeExpiredAuditEvents(tx, 1)).toMatchObject({ count: 2 });
      await tx.execute(sql`delete from audit_events where id = ${decision}`);
    })).rejects.toMatchObject(refused("DELETE"));
  });
});

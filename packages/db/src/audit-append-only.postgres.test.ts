import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { eq, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { createDb, type DatabaseHandle } from "./client.ts";
import {
  type ScratchDatabase,
  applyMigrationsBefore,
  createScratchDatabase,
  migrationsFolder,
} from "./migration-test-db.ts";
import { type AuditEventInput, insertAuditEvent, listAuditEvents } from "./repos/audit.ts";
import { createBot } from "./repos/bots.ts";
import { deleteUsersByIds } from "./repos/users.ts";
import { auditEvents, users } from "./schema.ts";

/**
 * Migration 0012: audit_events refuses UPDATE, DELETE and TRUNCATE in every session. Checked on
 * the migrated test database, and on a throwaway database migrated from the 0011 schema with a row
 * already in the table.
 */

const enabled = process.env.VERIFY_DATABASE === "1";
const runTag = `${process.pid}-${Date.now()}`;
/** 0000–0011: audit_events exists, without the triggers. */
const MIGRATIONS_BEFORE_APPEND_ONLY = 12;

/** SQLSTATE and message of a refused statement (drizzle wraps the postgres error in `cause`). */
async function refusal(statement: PromiseLike<unknown>): Promise<{ code?: string; message?: string }> {
  try {
    await statement;
  } catch (error) {
    const cause = (error as { cause?: { code?: string; message?: string } }).cause;
    return { code: cause?.code, message: cause?.message };
  }
  throw new Error("statement was not refused");
}

const refused = (operation: string) => ({
  code: "P0001",
  message: `audit_events is append-only: ${operation} refused`,
});

function decided(userId: string, botId: string): AuditEventInput {
  return {
    userId,
    botId,
    threadId: null,
    runId: null,
    initiatorKind: "person",
    eventType: "action.decided",
    action: "search",
    intent: "read",
    decision: "deny",
    decisionSource: "no_policy",
    ruleId: null,
    ruleLabel: null,
    carriedOut: false,
    decidedEventId: null,
    errorName: null,
  };
}

/** UPDATE, DELETE and TRUNCATE are each refused and the row is unchanged afterwards. */
async function expectAppendOnly(handle: DatabaseHandle, id: string): Promise<void> {
  const { db } = handle;
  const before = await db.select().from(auditEvents).where(eq(auditEvents.id, id));
  expect(before).toHaveLength(1);

  expect(
    await refusal(db.update(auditEvents).set({ decision: "allow", carriedOut: true }).where(eq(auditEvents.id, id))),
  ).toEqual(refused("UPDATE"));
  expect(await refusal(db.delete(auditEvents).where(eq(auditEvents.id, id)))).toEqual(refused("DELETE"));
  expect(await refusal(db.execute(sql`truncate audit_events`))).toEqual(refused("TRUNCATE"));
  // A raw statement without a WHERE clause gets no further.
  expect(await refusal(db.execute(sql`delete from audit_events`))).toEqual(refused("DELETE"));

  expect(await db.select().from(auditEvents).where(eq(auditEvents.id, id))).toEqual(before);
}

describe.skipIf(!enabled)("audit_events is append-only", () => {
  let handle: DatabaseHandle;
  const userId = crypto.randomUUID();
  let botId: string;

  beforeAll(async () => {
    handle = createDb();
    await handle.db.insert(users).values({ id: userId, email: `audit-append-${runTag}@example.com` });
    botId = (await createBot(handle.db, { userId, name: "Audited" })).id;
  });

  afterAll(async () => {
    if (!handle) return;
    await deleteUsersByIds(handle.db, [userId]);
    await handle.close();
  });

  test("UPDATE, DELETE and TRUNCATE are refused", async () => {
    const { id } = await insertAuditEvent(handle.db, decided(userId, botId));
    await expectAppendOnly(handle, id);
  });

  test("audit rows with tool call IDs, targets, or approval decisions are append-only", async () => {
    const threadId = crypto.randomUUID();
    const runId = crypto.randomUUID();
    const step5 = { threadId, runId, toolCallId: "call-1", target: { threadId } };
    const asked = await insertAuditEvent(handle.db, {
      ...decided(userId, botId),
      ...step5,
      decision: "ask",
      decisionSource: "ask",
    });
    for (const answer of [
      { eventType: "action.approved" as const, decision: "allow" as const },
      { eventType: "action.rejected" as const, decision: "deny" as const },
    ]) {
      const { id } = await insertAuditEvent(handle.db, {
        ...decided(userId, botId),
        ...step5,
        ...answer,
        decisionSource: "ask",
        decidedEventId: asked.id,
      });
      await expectAppendOnly(handle, id);
    }
    await expectAppendOnly(handle, asked.id);
  });

  test("deleting the user (cascading to their bots and threads) leaves their audit rows", async () => {
    const other = crypto.randomUUID();
    await handle.db.insert(users).values({ id: other, email: `audit-gone-${runTag}@example.com` });
    const otherBot = (await createBot(handle.db, { userId: other, name: "Gone" })).id;
    const { id } = await insertAuditEvent(handle.db, decided(other, otherBot));

    expect(await deleteUsersByIds(handle.db, [other])).toBe(1);

    const rows = await listAuditEvents(handle.db, { userId: other });
    expect(rows.map((row) => row.id)).toEqual([id]);
  });
});

describe.skipIf(!enabled)("migration 0012 on a database with audit rows", () => {
  let scratch: ScratchDatabase;
  let handle: DatabaseHandle;
  const userId = crypto.randomUUID();
  const botId = crypto.randomUUID();
  let auditId: string;

  beforeAll(async () => {
    scratch = await createScratchDatabase();
    handle = scratch.handle;
    await applyMigrationsBefore(handle, MIGRATIONS_BEFORE_APPEND_ONLY);
    await handle.db.execute(sql`insert into users (id, email) values (${userId}, ${`${userId}@example.com`})`);
    await handle.db.execute(
      sql`insert into bots (id, user_id, name, is_default) values (${botId}, ${userId}, 'Assistant', true)`,
    );
    // Raw SQL: the repo writes columns later migrations add.
    const [row] = await handle.db.execute<{ id: string }>(sql`
      insert into audit_events (user_id, bot_id, initiator_kind, event_type, action, intent, decision,
        decision_source, carried_out)
      values (${userId}, ${botId}, 'person', 'action.decided', 'search', 'read', 'deny', 'no_policy', false)
      returning id
    `);
    auditId = row!.id;
    await migrate(handle.db, { migrationsFolder });
  });

  afterAll(async () => {
    // DROP DATABASE is not affected by the triggers.
    await scratch?.drop();
  });

  test("installs the row-level and the TRUNCATE trigger", async () => {
    const triggers = await handle.db.execute<{ tgname: string }>(sql`
      select tgname from pg_trigger
      where tgrelid = 'audit_events'::regclass and not tgisinternal
      order by tgname
    `);
    expect(triggers.map((row) => row.tgname)).toEqual(["audit_events_append_only", "audit_events_no_truncate"]);
  });

  test("the row written before the migration is kept and can no longer change", async () => {
    await expectAppendOnly(handle, auditId);
  });

  test("new rows can still be appended", async () => {
    const { id } = await insertAuditEvent(handle.db, decided(userId, botId));
    expect(await listAuditEvents(handle.db, { userId })).toHaveLength(2);
    await expectAppendOnly(handle, id);
  });

  test("TRUNCATE users CASCADE does not reach audit_events", async () => {
    await handle.db.execute(sql`truncate users cascade`);
    expect(await listAuditEvents(handle.db, { userId })).toHaveLength(2);
  });
});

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
 * Migration 0024 (run_fk_cascade), applied to a throwaway database holding, under the 0023 schema,
 * a thread whose effect and interrupt were proposed by run r1 and executed / answered by run r2,
 * with r2 first in every scan order. Before 0024 the user cannot be deleted (23503); after it the
 * rows are kept as they were and the delete cascades.
 */

const enabled = process.env.VERIFY_DATABASE === "1";
/** 0000–0023: the schema before 0024. */
const MIGRATIONS_BEFORE_CASCADE = 24;

const R2 = "00000000-0000-4000-8000-000000000002";
const R1 = "ffffffff-ffff-4fff-bfff-ffffffffffff";

interface Seeded {
  userId: string;
  threadId: string;
  effectId: string;
  interruptId: string;
}

async function seedRoundTrip(handle: DatabaseHandle): Promise<Seeded> {
  const userId = crypto.randomUUID();
  const botId = crypto.randomUUID();
  const threadId = crypto.randomUUID();
  const effectId = crypto.randomUUID();
  const interruptId = crypto.randomUUID();
  const { db } = handle;
  await db.execute(sql`insert into users (id, email) values (${userId}, ${`${userId}@example.com`})`);
  await db.execute(sql`insert into bots (id, user_id, name, is_default) values (${botId}, ${userId}, 'Assistant', true)`);
  await db.execute(sql`insert into threads (id, user_id, bot_id) values (${threadId}, ${userId}, ${botId})`);
  await db.execute(sql`insert into runs (id, thread_id, status) values (${R2}, ${threadId}, 'completed')`);
  await db.execute(sql`insert into runs (id, thread_id, status) values (${R1}, ${threadId}, 'waiting_input')`);
  await db.execute(
    sql`insert into messages (id, thread_id, role, content, run_id) values ('a1', ${threadId}, 'assistant', '{"text":""}'::jsonb, ${R1})`,
  );
  await db.execute(sql`
    insert into external_effects
      (id, user_id, bot_id, thread_id, run_id, tool_call_id, tool, intent, args_fingerprint, status, decided_audit_id, executed_run_id)
    values
      (${effectId}, ${userId}, ${botId}, ${threadId}, ${R1}, 'call-1', 'send_email', 'write', ${"a".repeat(64)}, 'executing', ${crypto.randomUUID()}, ${R2})
  `);
  await db.execute(sql`
    insert into run_interrupts
      (id, user_id, bot_id, thread_id, run_id, kind, reason, tool_call_id, anchor_message_id, effect_id, status, decision, resolved_by_run_id, expires_at, resolved_at)
    values
      (${interruptId}, ${userId}, ${botId}, ${threadId}, ${R1}, 'approval_required', 'tool_call', 'call-1', 'a1', ${effectId}, 'resolved', 'approved', ${R2}, now() + interval '1 hour', now())
  `);
  return { userId, threadId, effectId, interruptId };
}

async function hitlRows(handle: DatabaseHandle) {
  const effects = await handle.db.execute<{ id: string; thread_id: string; run_id: string; executed_run_id: string }>(
    sql`select id, thread_id, run_id, executed_run_id from external_effects order by id`,
  );
  const interrupts = await handle.db.execute<{ id: string; thread_id: string; effect_id: string; resolved_by_run_id: string }>(
    sql`select id, thread_id, effect_id, resolved_by_run_id from run_interrupts order by id`,
  );
  return { effects: [...effects], interrupts: [...interrupts] };
}

async function deleteActions(handle: DatabaseHandle): Promise<Record<string, string>> {
  const rows = await handle.db.execute<{ conname: string; confdeltype: string }>(sql`
    select conname, confdeltype from pg_constraint
    where conname in ('external_effects_executed_run_fk', 'run_interrupts_resolved_by_run_fk', 'run_interrupts_effect_id_fk')
  `);
  return Object.fromEntries(rows.map((row) => [row.conname, row.confdeltype]));
}

async function deleteUser(handle: DatabaseHandle, userId: string): Promise<number> {
  const rows = await handle.db.execute(sql`delete from users where id = ${userId} returning id`);
  return rows.length;
}

describe.skipIf(!enabled)("0024 run_fk_cascade", () => {
  let scratch: ScratchDatabase;
  let handle: DatabaseHandle;
  let deleted: Seeded;
  let kept: Seeded;
  let before: Awaited<ReturnType<typeof hitlRows>>;

  beforeAll(async () => {
    scratch = await createScratchDatabase();
    handle = scratch.handle;
    await applyMigrationsBefore(handle, MIGRATIONS_BEFORE_CASCADE);
    deleted = await seedRoundTrip(handle);
    kept = await seedRoundTrip(handle);
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  test("before 0024 deleting the user is refused by external_effects_executed_run_fk", async () => {
    const error = await deleteUser(handle, deleted.userId).then(
      () => undefined,
      (caught: unknown) => caught as { cause?: { code?: string; constraint_name?: string } },
    );
    expect(error?.cause).toMatchObject({ code: "23503", constraint_name: "external_effects_executed_run_fk" });
    before = await hitlRows(handle);
    expect(before.effects).toHaveLength(2);
    expect(before.interrupts).toHaveLength(2);
  });

  test("0024 keeps every row and cascades only the two run references", async () => {
    await migrate(handle.db, { migrationsFolder });
    expect(await hitlRows(handle)).toEqual(before);
    expect(await deleteActions(handle)).toEqual({
      external_effects_executed_run_fk: "c",
      run_interrupts_resolved_by_run_fk: "c",
      run_interrupts_effect_id_fk: "a",
    });
  });

  test("after 0024 deleting the user removes their thread's rows and nobody else's", async () => {
    expect(await deleteUser(handle, deleted.userId)).toBe(1);
    const after = await hitlRows(handle);
    expect(after.effects.map((row) => row.id)).toEqual([kept.effectId]);
    expect(after.interrupts.map((row) => row.id)).toEqual([kept.interruptId]);
    const runs = await handle.db.execute<{ thread_id: string }>(sql`select thread_id from runs`);
    expect(new Set(runs.map((row) => row.thread_id))).toEqual(new Set([kept.threadId]));
  });
});

import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import type { DatabaseHandle } from "./client.ts";
import { type ScratchDatabase, applyMigrationsBefore, createScratchDatabase, migrationsFolder } from "./migration-test-db.ts";

/**
 * Migration 0027 adds remote approvals. An OwnBot interrupt written under the 0026 schema
 * keeps its null origin, while newly written remote interrupts must satisfy the new checks.
 */

const enabled = process.env.VERIFY_DATABASE === "1";
/** 0000–0026: the schema before 0027. */
const MIGRATIONS_BEFORE = 27;

type Row = Record<string, unknown>;

describe.skipIf(!enabled)("run_interrupts remote columns (migration 0027)", () => {
  let scratch: ScratchDatabase;
  let handle: DatabaseHandle;
  const userId = crypto.randomUUID();
  const botId = crypto.randomUUID();
  const threadId = crypto.randomUUID();
  const runId = crypto.randomUUID();
  const effectId = crypto.randomUUID();
  const oldId = crypto.randomUUID();
  let before: Row | undefined;

  beforeAll(async () => {
    scratch = await createScratchDatabase();
    handle = scratch.handle;
    const { db } = handle;
    await applyMigrationsBefore(handle, MIGRATIONS_BEFORE);
    await db.execute(sql`insert into users (id, email) values (${userId}, ${`${userId}@example.com`})`);
    await db.execute(sql`insert into bots (id, user_id, name, is_default) values (${botId}, ${userId}, 'Assistant', true)`);
    await db.execute(sql`insert into threads (id, user_id, bot_id) values (${threadId}, ${userId}, ${botId})`);
    await db.execute(sql`insert into runs (id, thread_id, status) values (${runId}, ${threadId}, 'waiting_input')`);
    await db.execute(sql`insert into messages (id, thread_id, role, content, run_id) values ('a1', ${threadId}, 'assistant', '{"text":""}'::jsonb, ${runId})`);
    await db.execute(sql`
      insert into external_effects (id, user_id, bot_id, thread_id, run_id, tool_call_id, tool, intent, args_fingerprint, status, decided_audit_id)
      values (${effectId}, ${userId}, ${botId}, ${threadId}, ${runId}, 'call-1', 'rename_thread', 'write', ${"a".repeat(64)}, 'intended', ${crypto.randomUUID()})
    `);
    await db.execute(sql`
      insert into run_interrupts (id, user_id, bot_id, thread_id, run_id, kind, reason, tool_call_id, anchor_message_id, effect_id, status, expires_at)
      values (${oldId}, ${userId}, ${botId}, ${threadId}, ${runId}, 'approval_required', 'tool_call', 'call-1', 'a1', ${effectId}, 'pending', now() + interval '1 hour')
    `);
    [before] = [...(await db.execute<Row>(sql`select * from run_interrupts where id = ${oldId}`))];
    await migrate(db, { migrationsFolder });
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  const insert = (fields: { kind: string; origin: string | null; remoteId: string | null; effect: string | null; toolCallId?: string | null }) =>
    handle.db.execute(sql`
      insert into run_interrupts
        (user_id, bot_id, thread_id, run_id, kind, origin, remote_interrupt_id, reason, tool_call_id, anchor_message_id, effect_id, status, expires_at)
      values (${userId}, ${botId}, ${threadId}, ${runId}, ${fields.kind}, ${fields.origin}, ${fields.remoteId}, 'tool_call',
        ${fields.toolCallId === undefined ? "call-2" : fields.toolCallId}, 'a1', ${fields.effect}, 'pending', now() + interval '1 hour')
    `);

  test("a legacy OwnBot interrupt keeps its original values and null origin", async () => {
    const [after] = [...(await handle.db.execute<Row>(sql`select * from run_interrupts where id = ${oldId}`))];
    expect(after).toEqual({ ...before, secret_prompt: null, origin: null, remote_interrupt_id: null, subagent_run_id: null, parent_subagent_run_id: null, parent_tool_call_id: null, original_tool_name: null, hand_off_reason: null, question: null, answer: null, skill_preview: null, confirm_block: null });
  });

  test("a remote approval keeps the agent's id and has no effect; the checks refuse the rest", async () => {
    await insert({ kind: "remote_approval", origin: "remote", remoteId: "agent-1", effect: null });
    const refused = [
      // Remote without the agent's id, an agent id on OwnBot's own, an effect on a remote approval,
      // a remote approval of no tool call, an origin nobody knows.
      { kind: "remote_approval", origin: "remote", remoteId: null, effect: null },
      { kind: "approval_required", origin: "ownbot", remoteId: "agent-2", effect: null },
      { kind: "remote_approval", origin: "remote", remoteId: "agent-3", effect: effectId },
      { kind: "remote_approval", origin: "remote", remoteId: "agent-4", effect: null, toolCallId: null },
      { kind: "remote_approval", origin: "ownbot", remoteId: null, effect: null },
      { kind: "approval_required", origin: "elsewhere", remoteId: null, effect: null },
    ];
    for (const fields of refused) {
      await expect(insert(fields), JSON.stringify(fields)).rejects.toMatchObject({ cause: { code: "23514" } });
    }
  });

  test("one row per agent interrupt of a run", async () => {
    await insert({ kind: "remote_approval", origin: "remote", remoteId: "agent-dup", effect: null });
    await expect(insert({ kind: "remote_approval", origin: "remote", remoteId: "agent-dup", effect: null })).rejects.toMatchObject({
      cause: { code: "23505" },
    });
  });
});

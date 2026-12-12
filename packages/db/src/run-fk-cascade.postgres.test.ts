import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { eq, sql } from "drizzle-orm";
import { createDb, type DatabaseHandle } from "./client.ts";
import { recordEffect, transitionEffect } from "./repos/effects.ts";
import { insertInterrupt, settleInterrupt } from "./repos/interrupts.ts";
import { createRun } from "./repos/runs.ts";
import { createThread, deleteThread } from "./repos/threads.ts";
import { deleteUsersByIds } from "./repos/users.ts";
import { externalEffects, messages, runInterrupts, runs, users } from "./schema.ts";
import { seedBot } from "./test-seed.ts";

/**
 * A thread whose HITL rows point at two of its runs: r1 proposed an effect and stopped on an
 * interrupt, r2 answered and executed it. Deleting the thread (or its user) deletes both runs in
 * one cascaded DELETE, and Postgres fires the RI triggers row by row in deletion order. r2 is
 * inserted first and has the lower id, so it comes first under a seq scan and under the
 * (thread_id, id) primary key alike: a NO ACTION reference to r2 is checked while the rows
 * cascading from r1 still exist.
 */

const enabled = process.env.VERIFY_DATABASE === "1";
const runTag = `${process.pid}-${Date.now()}`;

/** Run ids are only unique within a thread, so fixed ids order every thread's runs the same way. */
const R2 = "00000000-0000-4000-8000-000000000002";
const R1 = "ffffffff-ffff-4fff-bfff-ffffffffffff";
const FP = "a".repeat(64);
const HOUR = 60 * 60 * 1000;

interface Seeded {
  userId: string;
  threadId: string;
}

describe.skipIf(!enabled)("deleting a thread whose rows reference two of its runs", () => {
  let handle: DatabaseHandle;
  const userIds: string[] = [];

  beforeAll(() => {
    handle = createDb();
  });

  afterAll(async () => {
    if (!handle) return;
    await deleteUsersByIds(handle.db, userIds);
    await handle.close();
  });

  /** r2 then r1 in a new thread of a new user; r1 anchors its interrupt on message a1. */
  async function seedRuns(label: string): Promise<Seeded & { botId: string }> {
    const userId = crypto.randomUUID();
    userIds.push(userId);
    await handle.db.insert(users).values({ id: userId, email: `fk-${label}-${runTag}@example.com` });
    const botId = (await seedBot(handle.db, { userId })).id;
    const threadId = (await createThread(handle.db, { userId, botId })).id;
    await createRun(handle.db, { id: R2, threadId, status: "completed" });
    await createRun(handle.db, { id: R1, threadId, status: "waiting_input" });
    await handle.db
      .insert(messages)
      .values({ threadId, id: "a1", role: "assistant", content: { text: "" }, runId: R1 });
    return { userId, botId, threadId };
  }

  /** An effect proposed by r1 and executed by r2. */
  async function seedExecutedEffect(label: string): Promise<Seeded> {
    const scope = await seedRuns(label);
    const effectId = await proposeEffect(scope);
    await approve(scope, effectId);
    const executing = await transitionEffect(handle.db, { ...scope, effectId, to: "executing", executedRunId: R2 });
    expect(executing.ok).toBe(true);
    return scope;
  }

  /** An interrupt of r1, without an effect, answered by r2. */
  async function seedResolvedInterrupt(label: string): Promise<Seeded> {
    const scope = await seedRuns(label);
    const interrupt = await insertInterrupt(handle.db, {
      ...scope,
      runId: R1,
      kind: "question",
      reason: "question",
      toolCallId: null,
      anchorMessageId: "a1",
      effectId: null,
      expiresAt: new Date(Date.now() + HOUR),
    });
    const settled = await settleInterrupt(handle.db, {
      ...scope,
      interruptId: interrupt.id,
      to: "resolved",
      decision: "approved",
      resolvedByRunId: R2,
    });
    expect(settled.ok).toBe(true);
    return scope;
  }

  /** A pending approval of r1 naming r1's effect; nothing points at r2. */
  async function seedPendingApproval(label: string): Promise<Seeded> {
    const scope = await seedRuns(label);
    const effectId = await proposeEffect(scope);
    await insertInterrupt(handle.db, {
      ...scope,
      runId: R1,
      kind: "approval_required",
      reason: "tool_call",
      toolCallId: "call-1",
      anchorMessageId: "a1",
      effectId,
      expiresAt: new Date(Date.now() + HOUR),
    });
    return scope;
  }

  /** The whole HITL round trip: r1's approval of its effect, answered by r2, which executed it. */
  async function seedRoundTrip(label: string): Promise<Seeded> {
    const scope = await seedRuns(label);
    const effectId = await proposeEffect(scope);
    const interrupt = await insertInterrupt(handle.db, {
      ...scope,
      runId: R1,
      kind: "approval_required",
      reason: "tool_call",
      toolCallId: "call-1",
      anchorMessageId: "a1",
      effectId,
      expiresAt: new Date(Date.now() + HOUR),
    });
    const settled = await settleInterrupt(handle.db, {
      ...scope,
      interruptId: interrupt.id,
      to: "resolved",
      decision: "approved",
      resolvedByRunId: R2,
    });
    expect(settled.ok).toBe(true);
    await approve(scope, effectId);
    const executing = await transitionEffect(handle.db, { ...scope, effectId, to: "executing", executedRunId: R2 });
    expect(executing.ok).toBe(true);
    return scope;
  }

  async function proposeEffect(scope: Seeded & { botId: string }): Promise<string> {
    const recorded = await recordEffect(handle.db, {
      ...scope,
      runId: R1,
      toolCallId: "call-1",
      tool: "send_email",
      intent: "write",
      argsFingerprint: FP,
      status: "intended",
      decidedAuditId: crypto.randomUUID(),
    });
    expect(recorded.status).toBe("created");
    return recorded.effect.id;
  }

  async function approve(scope: Seeded, effectId: string): Promise<void> {
    const approved = await transitionEffect(handle.db, { ...scope, effectId, to: "approved" });
    expect(approved.ok).toBe(true);
  }

  /** Nothing of the thread is left in runs, external_effects or run_interrupts. */
  async function expectThreadGone(threadId: string): Promise<void> {
    for (const table of [runs, externalEffects, runInterrupts]) {
      expect(await handle.db.select().from(table).where(eq(table.threadId, threadId))).toEqual([]);
    }
  }

  test("deleting the user of a thread whose effect was executed by another of its runs", async () => {
    const { userId, threadId } = await seedExecutedEffect("effect-user");
    expect(await deleteUsersByIds(handle.db, [userId])).toBe(1);
    await expectThreadGone(threadId);
  });

  test("deleting a thread whose effect was executed by another of its runs", async () => {
    const { userId, threadId } = await seedExecutedEffect("effect-thread");
    expect(await deleteThread(handle.db, { userId, threadId })).toBe(true);
    await expectThreadGone(threadId);
  });

  test("deleting a thread after a full approval round trip across two runs", async () => {
    const { userId, threadId } = await seedRoundTrip("round-trip-thread");
    expect(await deleteThread(handle.db, { userId, threadId })).toBe(true);
    await expectThreadGone(threadId);
  });

  test("deleting the user after a full approval round trip across two runs", async () => {
    const { userId, threadId } = await seedRoundTrip("round-trip-user");
    expect(await deleteUsersByIds(handle.db, [userId])).toBe(1);
    await expectThreadGone(threadId);
  });

  // A thread delete reaches run_interrupts through messages before runs only because of the order
  // of the RI trigger names on threads; deleting the runs alone shows the reference holds by itself.
  test("deleting a thread's runs whose interrupt was answered by another of its runs", async () => {
    const { threadId } = await seedResolvedInterrupt("interrupt-runs");
    await handle.db.execute(sql`delete from runs where thread_id = ${threadId}`);
    await expectThreadGone(threadId);
  });

  // run_interrupts_effect_id_fk stays NO ACTION: the effect's check is queued by a cascaded delete,
  // so it runs after the cascade from the same run has removed the interrupt.
  test("deleting a thread's runs while an approval names its run's effect", async () => {
    const { threadId } = await seedPendingApproval("approval-runs");
    await handle.db.execute(sql`delete from runs where thread_id = ${threadId}`);
    await expectThreadGone(threadId);
  });
});

import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import { createDb, type DatabaseHandle } from "./client.ts";
import { createBot } from "./repos/bots.ts";
import {
  type RecordEffectInput,
  markExecutingEffectsUncertain,
  recordEffect,
  transitionEffect,
} from "./repos/effects.ts";
import { type InsertInterruptInput, insertInterrupt, listPendingInterrupts, settleInterrupt, settleInterruptInTransaction } from "./repos/interrupts.ts";
import { createRun, transitionRun } from "./repos/runs.ts";
import { archiveThread, createThread, lockThreadForWrite } from "./repos/threads.ts";
import { deleteUsersByIds } from "./repos/users.ts";
import { externalEffects, messages, runInterrupts, runs, users } from "./schema.ts";
import { IsolationError } from "./scope.ts";
import { seedBot } from "./test-seed.ts";

const enabled = process.env.VERIFY_DATABASE === "1";
const runTag = `${process.pid}-${Date.now()}`;

const FP_A = "a".repeat(64);
const FP_B = "b".repeat(64);
const HOUR = 60 * 60 * 1000;

/** SQLSTATE and constraint of a rejected statement (drizzle wraps the postgres error in `cause`). */
async function rejection(statement: PromiseLike<unknown>): Promise<{ code?: string; constraint?: string }> {
  try {
    await statement;
  } catch (error) {
    const cause = (error as { cause?: { code?: string; constraint_name?: string } }).cause;
    return { code: cause?.code, constraint: cause?.constraint_name };
  }
  throw new Error("statement was not rejected");
}

interface RunScope {
  userId: string;
  botId: string;
  threadId: string;
  runId: string;
}

describe.skipIf(!enabled)("run interrupts and external effects", () => {
  let handle: DatabaseHandle;
  const userA = crypto.randomUUID();
  const userB = crypto.randomUUID();
  let botA: string;
  let botB: string;

  beforeAll(async () => {
    handle = createDb();
    await handle.db.insert(users).values([
      { id: userA, email: `hitl-a-${runTag}@example.com` },
      { id: userB, email: `hitl-b-${runTag}@example.com` },
    ]);
    botA = (await seedBot(handle.db, { userId: userA })).id;
    botB = (await seedBot(handle.db, { userId: userB })).id;
  });

  afterAll(async () => {
    if (!handle) return;
    await deleteUsersByIds(handle.db, [userA, userB]);
    await handle.close();
  });

  /** A running run in a new thread (or the given one), with the assistant message a1 to anchor on. */
  async function newRun(userId: string, botId: string, threadId?: string): Promise<RunScope> {
    const thread = threadId ?? (await createThread(handle.db, { userId, botId })).id;
    const run = await createRun(handle.db, { threadId: thread, status: "running" });
    await handle.db
      .insert(messages)
      .values({ threadId: thread, id: `a1-${run.id}`, role: "assistant", content: { text: "" }, runId: run.id });
    return { userId, botId, threadId: thread, runId: run.id };
  }

  const anchorOf = (scope: RunScope) => `a1-${scope.runId}`;

  function effect(scope: RunScope, overrides: Partial<RecordEffectInput> = {}): RecordEffectInput {
    return {
      ...scope,
      toolCallId: "call-1",
      tool: "rename_thread",
      intent: "write",
      argsFingerprint: FP_A,
      status: "intended",
      decidedAuditId: crypto.randomUUID(),
      ...overrides,
    };
  }

  function interrupt(
    scope: RunScope,
    effectId: string | null,
    overrides: Partial<InsertInterruptInput> = {},
  ): InsertInterruptInput {
    return {
      ...scope,
      kind: "approval_required",
      reason: "tool_call",
      toolCallId: "call-1",
      anchorMessageId: anchorOf(scope),
      effectId,
      expiresAt: new Date(Date.now() + 24 * HOUR),
      ...overrides,
    };
  }

  async function pendingApproval(scope: RunScope, overrides: Partial<InsertInterruptInput> = {}) {
    const recorded = await recordEffect(handle.db, effect(scope));
    const pending = await insertInterrupt(handle.db, interrupt(scope, recorded.effect.id, overrides));
    return { effect: recorded.effect, interrupt: pending };
  }

  test("an effect is recorded once per (thread, run, tool call); other arguments under the same key are refused", async () => {
    const scope = await newRun(userA, botA);

    const first = await recordEffect(handle.db, effect(scope));
    expect(first).toMatchObject({ status: "created", effect: { status: "intended", argsFingerprint: FP_A } });

    const replay = await recordEffect(handle.db, effect(scope));
    expect(replay).toEqual({ status: "existing", effect: first.effect });

    const changed = await recordEffect(handle.db, effect(scope, { argsFingerprint: FP_B }));
    expect(changed).toEqual({ status: "fingerprint_mismatch", effect: first.effect });

    // The key is scoped by run: the same tool call id in another run of the thread is another call.
    // (One running run per thread: the first one ends before the next starts.)
    await transitionRun(handle.db, { threadId: scope.threadId, runId: scope.runId, from: ["running"], to: "completed" });
    const nextRun = await newRun(userA, botA, scope.threadId);
    expect((await recordEffect(handle.db, effect(nextRun))).status).toBe("created");

    // Concurrent records of one key insert once.
    const racing = await newRun(userA, botA);
    const results = await Promise.all([
      recordEffect(handle.db, effect(racing, { status: "executing" })),
      recordEffect(handle.db, effect(racing, { status: "executing" })),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual(["created", "existing"]);
    const rows = await handle.db
      .select()
      .from(externalEffects)
      .where(and(eq(externalEffects.threadId, racing.threadId), eq(externalEffects.runId, racing.runId)));
    expect(rows).toHaveLength(1);
  });

  test("effect status changes are compare-and-set along the ledger; final statuses stay final", async () => {
    const scope = await newRun(userA, botA);
    const { effect: intended } = await recordEffect(handle.db, effect(scope));
    const at = { userId: userA, threadId: scope.threadId, effectId: intended.id };

    expect(await transitionEffect(handle.db, { ...at, to: "executing" })).toMatchObject({
      ok: false,
      reason: "status",
      effect: { status: "intended" },
    });
    // The arguments about to run must be the ones recorded.
    expect(await transitionEffect(handle.db, { ...at, to: "approved", argsFingerprint: FP_B })).toMatchObject({
      ok: false,
      reason: "fingerprint_mismatch",
      effect: { status: "intended" },
    });
    expect(await transitionEffect(handle.db, { ...at, to: "approved", argsFingerprint: FP_A })).toMatchObject({
      ok: true,
      effect: { status: "approved" },
    });

    // The call runs in the resume run, once the interrupted run waits (one running run per thread).
    await transitionRun(handle.db, { threadId: scope.threadId, runId: scope.runId, from: ["running"], to: "waiting_input" });
    const executor = await createRun(handle.db, { threadId: scope.threadId, status: "running" });
    const executing = await transitionEffect(handle.db, { ...at, to: "executing", executedRunId: executor.id });
    expect(executing).toMatchObject({ ok: true, effect: { status: "executing", executedRunId: executor.id } });
    expect(await transitionEffect(handle.db, { ...at, to: "completed" })).toMatchObject({ ok: true });
    for (const to of ["failed", "uncertain", "executing", "intended"] as const) {
      expect(await transitionEffect(handle.db, { ...at, to })).toMatchObject({
        ok: false,
        reason: "status",
        effect: { status: "completed" },
      });
    }

    // Approve and deny of an intended effect racing: exactly one wins.
    const other = await recordEffect(handle.db, effect(scope, { toolCallId: "call-2" }));
    const raced = await Promise.all(
      (["approved", "denied"] as const).map((to) =>
        transitionEffect(handle.db, { userId: userA, threadId: scope.threadId, effectId: other.effect.id, from: ["intended"], to }),
      ),
    );
    expect(raced.filter((result) => result.ok)).toHaveLength(1);

    // An approved effect the policy refuses at run time ends denied; denied is final.
    const third = await recordEffect(handle.db, effect(scope, { toolCallId: "call-3" }));
    const at3 = { userId: userA, threadId: scope.threadId, effectId: third.effect.id };
    expect(await transitionEffect(handle.db, { ...at3, to: "approved" })).toMatchObject({ ok: true });
    expect(await transitionEffect(handle.db, { ...at3, from: ["intended"], to: "denied" })).toMatchObject({ ok: false, reason: "status" });
    expect(await transitionEffect(handle.db, { ...at3, from: ["approved"], to: "denied" })).toMatchObject({
      ok: true,
      effect: { status: "denied" },
    });
    expect(await transitionEffect(handle.db, { ...at3, to: "executing" })).toMatchObject({ ok: false, reason: "status" });
  });

  test("two users: nothing of one is read, written or answered through the other", async () => {
    const scopeA = await newRun(userA, botA);
    const { effect: effectA, interrupt: interruptA } = await pendingApproval(scopeA);
    const scopeB = await newRun(userB, botB);
    const { interrupt: interruptB } = await pendingApproval(scopeB);

    // B names A's thread, with B's bot or A's.
    await expect(recordEffect(handle.db, effect({ ...scopeA, userId: userB, botId: botB }))).rejects.toThrow(IsolationError);
    await expect(recordEffect(handle.db, effect({ ...scopeA, userId: userB }))).rejects.toThrow(IsolationError);
    await expect(
      insertInterrupt(handle.db, interrupt({ ...scopeA, userId: userB, botId: botB }, null, { toolCallId: "x" })),
    ).rejects.toThrow(IsolationError);
    // A's effect from B's run.
    await expect(insertInterrupt(handle.db, interrupt(scopeB, effectA.id))).rejects.toThrow(IsolationError);

    expect(
      await transitionEffect(handle.db, { userId: userB, threadId: scopeA.threadId, effectId: effectA.id, to: "approved" }),
    ).toEqual({ ok: false, reason: "not_found" });
    expect(
      await settleInterrupt(handle.db, {
        userId: userB,
        threadId: scopeA.threadId,
        interruptId: interruptA.id,
        to: "cancelled",
        resolvedByRunId: null,
      }),
    ).toEqual({ ok: false, current: null });

    const pendingA = (await listPendingInterrupts(handle.db, { userId: userA })).map((row) => row.id);
    const pendingB = (await listPendingInterrupts(handle.db, { userId: userB })).map((row) => row.id);
    expect(pendingA).toContain(interruptA.id);
    expect(pendingA).not.toContain(interruptB.id);
    expect(pendingB).toEqual([interruptB.id]);

    const [stillPending] = await handle.db.select().from(runInterrupts).where(eq(runInterrupts.id, interruptA.id));
    expect(stillPending?.status).toBe("pending");
  });

  test("another thread's interrupt or effect is not found from this thread", async () => {
    const one = await newRun(userA, botA);
    const two = await newRun(userA, botA);
    const { effect: effectOne, interrupt: interruptOne } = await pendingApproval(one);

    expect(
      await settleInterrupt(handle.db, {
        userId: userA,
        threadId: two.threadId,
        interruptId: interruptOne.id,
        to: "resolved",
        decision: "approved",
        resolvedByRunId: two.runId,
      }),
    ).toEqual({ ok: false, current: null });
    expect(
      await transitionEffect(handle.db, { userId: userA, threadId: two.threadId, effectId: effectOne.id, to: "approved" }),
    ).toEqual({ ok: false, reason: "not_found" });
    await expect(insertInterrupt(handle.db, interrupt(two, effectOne.id))).rejects.toThrow(IsolationError);
    // An anchor must be a message of the interrupt's own thread.
    expect(
      await rejection(
        handle.db.insert(runInterrupts).values({ ...interrupt(two, null), anchorMessageId: anchorOf(one), status: "pending" }),
      ),
    ).toEqual({ code: "23503", constraint: "run_interrupts_anchor_message_fk" });

    const [row] = await handle.db.select().from(runInterrupts).where(eq(runInterrupts.id, interruptOne.id));
    expect(row?.status).toBe("pending");
  });

  test("two concurrent resumes of one interrupt: exactly one wins", async () => {
    const scope = await newRun(userA, botA);
    const { interrupt: pending } = await pendingApproval(scope);
    await transitionRun(handle.db, { threadId: scope.threadId, runId: scope.runId, from: ["running"], to: "waiting_input" });
    const resumes = await Promise.all(
      (["approved", "rejected"] as const).map(async (decision) => {
        // Queued: only one resume run could be running on the thread; the race here is the interrupt's.
        const resume = await createRun(handle.db, { threadId: scope.threadId, status: "queued" });
        return handle.db.transaction(async (tx) => {
          await lockThreadForWrite(tx, { threadId: scope.threadId, userId: userA });
          const settled = await settleInterruptInTransaction(tx, {
            userId: userA,
            threadId: scope.threadId,
            interruptId: pending.id,
            to: "resolved",
            decision,
            resolvedByRunId: resume.id,
          });
          if (!settled.ok) return { decision, settled, run: null };
          const run = await transitionRun(tx, {
            threadId: scope.threadId,
            runId: scope.runId,
            from: ["waiting_input"],
            to: "completed",
            finishedAt: new Date(),
          });
          return { decision, settled, run };
        });
      }),
    );

    const winners = resumes.filter((resume) => resume.settled.ok);
    const losers = resumes.filter((resume) => !resume.settled.ok);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(winners[0]!.run).toMatchObject({ ok: true, run: { status: "completed" } });
    expect(losers[0]!.settled).toMatchObject({ ok: false, current: { status: "resolved", decision: winners[0]!.decision } });

    const [row] = await handle.db.select().from(runInterrupts).where(eq(runInterrupts.id, pending.id));
    expect(row).toMatchObject({ status: "resolved", decision: winners[0]!.decision });
    expect(row?.resolvedAt).toBeInstanceOf(Date);
    const [run] = await handle.db
      .select({ status: runs.status })
      .from(runs)
      .where(and(eq(runs.threadId, scope.threadId), eq(runs.id, scope.runId)));
    expect(run?.status).toBe("completed");
  });

  test("expiry: past expires_at an interrupt is not listed and cannot be resolved, only expired", async () => {
    const scope = await newRun(userA, botA);
    const { interrupt: late } = await pendingApproval(scope, { expiresAt: new Date(Date.now() - HOUR) });
    const fresh = await insertInterrupt(handle.db, interrupt(scope, null, { toolCallId: "call-2" }));
    const at = { userId: userA, threadId: scope.threadId };

    expect((await listPendingInterrupts(handle.db, { userId: userA })).map((row) => row.id)).not.toContain(late.id);
    expect(
      await settleInterrupt(handle.db, {
        ...at,
        interruptId: late.id,
        to: "resolved",
        decision: "approved",
        resolvedByRunId: scope.runId,
      }),
    ).toMatchObject({ ok: false, current: { status: "pending" } });
    expect(await settleInterrupt(handle.db, { ...at, interruptId: late.id, to: "expired" })).toMatchObject({
      ok: true,
      interrupt: { status: "expired", decision: null, resolvedByRunId: null },
    });

    // Not yet expired: cannot be expired, can be cancelled.
    expect(await settleInterrupt(handle.db, { ...at, interruptId: fresh.id, to: "expired" })).toMatchObject({
      ok: false,
      current: { status: "pending" },
    });
    expect(
      await settleInterrupt(handle.db, { ...at, interruptId: fresh.id, to: "cancelled", resolvedByRunId: null }),
    ).toMatchObject({ ok: true, interrupt: { status: "cancelled" } });
    expect(await settleInterrupt(handle.db, { ...at, interruptId: fresh.id, to: "expired" })).toMatchObject({
      ok: false,
      current: { status: "cancelled" },
    });
  });

  test("an archived thread's interrupts are not listed", async () => {
    const scope = await newRun(userA, botA);
    const { interrupt: pending } = await pendingApproval(scope);
    expect((await listPendingInterrupts(handle.db, { userId: userA })).map((row) => row.id)).toContain(pending.id);
    await archiveThread(handle.db, { threadId: scope.threadId, userId: userA });
    expect((await listPendingInterrupts(handle.db, { userId: userA })).map((row) => row.id)).not.toContain(pending.id);
  });

  test("a thread of another of the user's bots is refused", async () => {
    const other = (await createBot(handle.db, { userId: userA, name: `Other ${runTag}` })).id;
    const scope = await newRun(userA, botA);
    await expect(recordEffect(handle.db, effect({ ...scope, botId: other }))).rejects.toThrow(IsolationError);
    await expect(insertInterrupt(handle.db, interrupt({ ...scope, botId: other }, null))).rejects.toThrow(IsolationError);
  });

  test("CHECKs refuse inconsistent rows", async () => {
    const scope = await newRun(userA, botA);
    const base = { ...interrupt(scope, null), status: "pending" as const };
    const interruptCases: Array<[Record<string, unknown>, string]> = [
      [{ kind: "chat" }, "run_interrupts_kind_check"],
      [{ status: "open", resolvedAt: new Date() }, "run_interrupts_status_check"],
      [{ toolCallId: null }, "run_interrupts_approval_tool_call_check"],
      [{ decision: "approved" }, "run_interrupts_resolved_decision_check"],
      [{ status: "resolved", resolvedAt: new Date() }, "run_interrupts_resolved_decision_check"],
      [{ status: "cancelled" }, "run_interrupts_resolved_at_check"],
      [{ resolvedByRunId: scope.runId }, "run_interrupts_pending_unanswered_check"],
      [{ status: "resolved", decision: "maybe", resolvedAt: new Date() }, "run_interrupts_decision_check"],
    ];
    for (const [overrides, constraint] of interruptCases) {
      expect(await rejection(handle.db.insert(runInterrupts).values({ ...base, ...overrides } as never))).toEqual({
        code: "23514",
        constraint,
      });
    }
    const effectBase = effect(scope);
    for (const [overrides, constraint] of [
      [{ argsFingerprint: "A".repeat(64) }, "external_effects_args_fingerprint_check"],
      [{ argsFingerprint: "a".repeat(63) }, "external_effects_args_fingerprint_check"],
      [{ status: "done" }, "external_effects_status_check"],
    ] as Array<[Record<string, unknown>, string]>) {
      expect(await rejection(handle.db.insert(externalEffects).values({ ...effectBase, ...overrides } as never))).toEqual({
        code: "23514",
        constraint,
      });
    }
  });

  test("startup sweep: executing effects become uncertain, nothing else changes, and they are never replayed", async () => {
    const scopeA = await newRun(userA, botA);
    const scopeB = await newRun(userB, botB);
    const executingA = await recordEffect(handle.db, effect(scopeA, { status: "executing" }));
    const executingB = await recordEffect(handle.db, effect(scopeB, { status: "executing" }));
    const intended = await recordEffect(handle.db, effect(scopeA, { toolCallId: "call-2" }));

    expect(await markExecutingEffectsUncertain(handle.db)).toBeGreaterThanOrEqual(2);
    expect(await markExecutingEffectsUncertain(handle.db)).toBe(0);

    const ids = [executingA.effect.id, executingB.effect.id, intended.effect.id];
    const rows = await handle.db.select().from(externalEffects).where(inArray(externalEffects.id, ids));
    expect(new Map(rows.map((row) => [row.id, row.status]))).toEqual(
      new Map([
        [executingA.effect.id, "uncertain"],
        [executingB.effect.id, "uncertain"],
        [intended.effect.id, "intended"],
      ]),
    );
    // A replay finds it uncertain (the caller reports "outcome unknown"); it cannot run again.
    expect(await recordEffect(handle.db, effect(scopeA, { status: "executing" }))).toMatchObject({
      status: "existing",
      effect: { status: "uncertain" },
    });
    expect(
      await transitionEffect(handle.db, { userId: userA, threadId: scopeA.threadId, effectId: executingA.effect.id, to: "completed" }),
    ).toMatchObject({ ok: false, reason: "status" });
  });
});

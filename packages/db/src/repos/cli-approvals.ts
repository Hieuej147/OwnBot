import { lockActorAccess } from "./actor-access.ts";
import { botAccessCondition } from "./host-access.ts";
import { and, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import type { ActionIntent, AnswerApprovalBody, SkillApprovalPreview } from "@ownbot/contracts";
import type { Db, DbTransaction } from "../client.ts";
import { auditEvents, bots, externalEffects, runInterrupts, runs, threads, type RunInterrupt } from "../schema.ts";
import { insertAuditEvent } from "./audit.ts";
import { recordEffect, transitionEffect } from "./effects.ts";
import { insertInterruptInTransaction, settleInterruptInTransaction } from "./interrupts.ts";
import { lockThreadForWrite } from "./threads.ts";

type Scope = { userId: string; botId: string; threadId: string; runId: string };

export async function createCliApproval(tx: DbTransaction, input: Scope & {
  tool: string; intent: ActionIntent; decidedAuditId: string; argsFingerprint: string;
  anchorMessageId: string; toolCallId: string; expiresAt: Date;
  handOffReason?: string | undefined;
  skillPreview?: SkillApprovalPreview | undefined;
}) {
  const { tool, intent, decidedAuditId, argsFingerprint, handOffReason, skillPreview, ...scope } = input;
  await lockThreadForWrite(tx, scope);
  const [run] = await tx.select({ id: runs.id }).from(runs).where(and(
    eq(runs.threadId, scope.threadId), eq(runs.id, scope.runId), eq(runs.status, "running"),
    isNull(runs.stopRequestedAt),
  )).for("update");
  if (!run) throw new Error("CLI run is no longer accepting permissions");
  const record = await recordEffect(tx, { ...scope, tool, intent, decidedAuditId, argsFingerprint, status: "intended" });
  if (record.status !== "created") throw new Error("CLI permission was already recorded");
  if (handOffReason !== undefined) {
    await insertAuditEvent(tx, {
      userId: scope.userId, botId: scope.botId, threadId: scope.threadId, runId: scope.runId, toolCallId: scope.toolCallId,
      eventType: "action.hand_off_requested", initiatorKind: "system", action: tool, intent,
      target: {}, decision: "hand_off", decisionSource: "lifecycle", carriedOut: false, decidedEventId: decidedAuditId,
    });
  }
  return insertInterruptInTransaction(tx, {
    ...scope, kind: handOffReason === undefined ? "approval_required" : "hand_off", reason: "tool_call",
    ...(handOffReason === undefined ? {} : { handOffReason }), effectId: record.effect.id,
    ...(skillPreview ? { skillPreview } : {}),
  });
}

async function auditHandOffSettlement(tx: DbTransaction, interrupt: RunInterrupt, effect: {
  tool: string; intent: ActionIntent; decidedAuditId: string | null;
}, outcome: "done_by_person" | "rejected" | "cancelled") {
  const { userId, botId, threadId, runId, toolCallId } = interrupt;
  await insertAuditEvent(tx, {
    userId, botId, threadId, runId, toolCallId, eventType: "action.hand_off_settled",
    initiatorKind: outcome === "cancelled" ? "system" : "person", action: effect.tool, intent: effect.intent,
    target: {}, decision: outcome === "done_by_person" ? "hand_off" : "deny",
    decisionSource: outcome === "cancelled" ? "lifecycle" : "user_request",
    reason: outcome, carriedOut: false, decidedEventId: effect.decidedAuditId,
  });
}

export async function cancelCliApproval(tx: DbTransaction, interrupt: RunInterrupt) {
  if (!interrupt.effectId) return;
  const outcome = await settleInterruptInTransaction(tx, { ...interrupt, interruptId: interrupt.id, to: "cancelled", resolvedByRunId: null });
  if (!outcome.ok) return;
  const effect = await transitionEffect(tx, { ...interrupt, effectId: interrupt.effectId, from: ["intended"], to: "denied" });
  if (!effect.ok) throw new Error("CLI permission effect changed during cancellation");
  if (interrupt.kind === "hand_off") await auditHandOffSettlement(tx, interrupt, effect.effect, "cancelled");
}

/** Live approvals and questions cannot be replayed after their waiting worker is lost. */
export async function cancelRunCliApprovals(tx: DbTransaction, scope: Omit<Scope, "botId">, keepInterruptId?: string) {
  const pending = await tx.select({ interrupt: runInterrupts }).from(runInterrupts)
    .innerJoin(bots, and(eq(bots.id, runInterrupts.botId), botAccessCondition(scope.userId)))
    .where(and(eq(runInterrupts.userId, scope.userId), eq(runInterrupts.threadId, scope.threadId),
      eq(runInterrupts.runId, scope.runId), eq(runInterrupts.status, "pending"),
      inArray(runInterrupts.kind, ["approval_required", "hand_off", "question"])));
  for (const { interrupt } of pending) {
    if (interrupt.id === keepInterruptId) continue;
    if (interrupt.kind === "question") {
      await settleInterruptInTransaction(tx, { ...scope, interruptId: interrupt.id, to: "cancelled", resolvedByRunId: null });
    } else {
      await cancelCliApproval(tx, interrupt);
    }
  }
}

export async function answerCliApproval(db: Db, scope: Omit<Scope, "runId"> & { interruptId: string }, answer: AnswerApprovalBody) {
  if (!("approved" in answer) && !("doneByPerson" in answer)) return null;
  return db.transaction(async (tx) => {
    if (!await lockActorAccess(tx, scope.userId)) return undefined;
    await lockThreadForWrite(tx, scope);
    const [row] = await tx.select({ interrupt: runInterrupts, effect: externalEffects, ask: auditEvents })
      .from(runInterrupts)
      .innerJoin(threads, and(eq(threads.id, runInterrupts.threadId), eq(threads.userId, scope.userId), isNull(threads.archivedAt)))
      .innerJoin(bots, and(eq(bots.id, threads.botId), botAccessCondition(scope.userId), isNull(bots.archivedAt)))
      .innerJoin(runs, and(eq(runs.threadId, threads.id), eq(runs.id, runInterrupts.runId), eq(runs.status, "running"), isNull(runs.stopRequestedAt)))
      .innerJoin(externalEffects, and(eq(externalEffects.id, runInterrupts.effectId), eq(externalEffects.userId, scope.userId)))
      .innerJoin(auditEvents, and(eq(auditEvents.id, externalEffects.decidedAuditId), eq(auditEvents.userId, scope.userId)))
      .where(and(eq(runInterrupts.id, scope.interruptId), eq(runInterrupts.threadId, scope.threadId),
        eq(runInterrupts.userId, scope.userId), eq(runInterrupts.botId, scope.botId)))
      .for("update", { of: runs });
    if (!row) return undefined;
    const { interrupt, effect, ask } = row;
    if (interrupt.kind !== "hand_off" && interrupt.kind !== "approval_required") return undefined;
    const handOff = interrupt.kind === "hand_off";
    if (handOff !== ("doneByPerson" in answer)) return null;
    const [current] = await tx.select({ id: runs.id }).from(runs).where(and(
      eq(runs.id, interrupt.runId), eq(runs.threadId, scope.threadId),
      or(isNull(runs.leaseOwner), gt(runs.leaseUntil, sql`clock_timestamp()`)),
    ));
    if (!current) return null;
    const decision = "doneByPerson" in answer ? answer.doneByPerson ? "done_by_person" : "rejected"
      : answer.approved ? "approved" : "rejected";
    const outcome = await settleInterruptInTransaction(tx, {
      ...scope, to: "resolved", decision, resolvedByRunId: interrupt.runId,
    });
    if (!outcome.ok) return null;
    const updated = await transitionEffect(tx, {
      ...scope, effectId: effect.id, argsFingerprint: effect.argsFingerprint,
      from: ["intended"], to: decision === "rejected" ? "denied" : decision,
    });
    if (!updated.ok) throw new Error("CLI permission effect changed during approval");
    if (handOff) {
      await auditHandOffSettlement(tx, interrupt, effect, decision === "done_by_person" ? decision : "rejected");
      return interrupt.runId;
    }
    const approved = decision === "approved";
    await insertAuditEvent(tx, {
      userId: scope.userId, botId: scope.botId, threadId: scope.threadId, runId: interrupt.runId,
      initiatorKind: "person", eventType: approved ? "action.approved" : "action.rejected",
      action: ask.action, intent: ask.intent, toolCallId: interrupt.toolCallId, target: ask.target,
      decision: approved ? "allow" : "deny", decisionSource: "approval",
      ruleId: ask.ruleId, ruleLabel: ask.ruleLabel, reason: null, carriedOut: false, decidedEventId: ask.id, errorName: null,
    });
    return interrupt.runId;
  });
}

export async function cliApprovalDecision(db: Db, scope: Scope, interruptId: string, decidedAuditId: string) {
  const [row] = await db.select({ status: runInterrupts.status, decision: runInterrupts.decision, approvedAuditId: auditEvents.id, target: auditEvents.target })
    .from(runInterrupts)
    .leftJoin(auditEvents, and(eq(auditEvents.decidedEventId, decidedAuditId), eq(auditEvents.userId, scope.userId),
      eq(auditEvents.threadId, scope.threadId), eq(auditEvents.runId, scope.runId), eq(auditEvents.eventType, "action.approved")))
    .where(and(eq(runInterrupts.id, interruptId), eq(runInterrupts.runId, scope.runId), eq(runInterrupts.threadId, scope.threadId),
      eq(runInterrupts.userId, scope.userId), eq(runInterrupts.botId, scope.botId))).limit(1);
  if (row?.status === "pending") return undefined;
  if (row?.status === "expired") return "expired" as const;
  if (row?.decision === "done_by_person") return "done_by_person" as const;
  return row?.decision === "approved" && row.approvedAuditId && row.target ? { auditId: row.approvedAuditId, target: row.target } : null;
}

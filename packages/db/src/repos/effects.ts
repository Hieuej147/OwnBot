import { and, eq, inArray, sql } from "drizzle-orm";
import {
  EFFECT_STATUSES,
  EFFECT_TRANSITIONS,
  type ActionIntent,
  type EffectStatus,
} from "@ownbot/contracts";
import type { Db, DbTransaction } from "../client.ts";
import { type ExternalEffect, externalEffects } from "../schema.ts";
import { IsolationError, requireMembership } from "../scope.ts";

/** The statuses `to` may be reached from (contracts EFFECT_TRANSITIONS). */
function effectSources(to: EffectStatus): EffectStatus[] {
  return EFFECT_STATUSES.filter((from) => EFFECT_TRANSITIONS[from].includes(to));
}

export interface RecordEffectInput {
  userId: string;
  botId: string;
  threadId: string;
  runId: string;
  toolCallId: string;
  tool: string;
  intent: ActionIntent;
  argsFingerprint: string;
  /** intended: waits for approval; executing: allowed at once. */
  status: "intended" | "executing";
  decidedAuditId: string;
}

/**
 * created: the call is new. existing: the key (thread, run, tool call) was recorded before with
 * the same arguments — a replay; the caller decides from effect.status and never runs an
 * executing or uncertain effect again. fingerprint_mismatch: same key, other arguments; refused,
 * nothing written.
 */
export type RecordEffectResult =
  | { status: "created"; effect: ExternalEffect }
  | { status: "existing"; effect: ExternalEffect }
  | { status: "fingerprint_mismatch"; effect: ExternalEffect };

/**
 * Records a tool call with side effects under its idempotency key (thread_id, run_id,
 * tool_call_id), in a thread the user owns with this bot (IsolationError otherwise). Concurrent
 * records of one key insert once.
 */
export async function recordEffect(db: Db | DbTransaction, input: RecordEffectInput): Promise<RecordEffectResult> {
  await requireMembership(db, input);
  const [created] = await db
    .insert(externalEffects)
    .values(input)
    .onConflictDoNothing({
      target: [externalEffects.threadId, externalEffects.runId, externalEffects.toolCallId],
    })
    .returning();
  if (created) return { status: "created", effect: created };
  const [existing] = await db
    .select()
    .from(externalEffects)
    .where(
      and(
        eq(externalEffects.threadId, input.threadId),
        eq(externalEffects.runId, input.runId),
        eq(externalEffects.toolCallId, input.toolCallId),
        eq(externalEffects.userId, input.userId),
      ),
    )
    .limit(1);
  if (!existing) {
    throw new IsolationError(`user ${input.userId} has no access to thread ${input.threadId}`);
  }
  return existing.argsFingerprint === input.argsFingerprint
    ? { status: "existing", effect: existing }
    : { status: "fingerprint_mismatch", effect: existing };
}

export interface TransitionEffectInput {
  userId: string;
  threadId: string;
  effectId: string;
  to: EffectStatus;
  /**
   * The statuses the caller means to move from, a subset of those `to` may follow; default: all
   * of them. A caller names them where two paths reach `to` (denied: from intended or approved).
   */
  from?: readonly EffectStatus[];
  /** When given, the stored fingerprint must equal it (the arguments about to run). */
  argsFingerprint?: string;
  /** approved -> executing: the run that executes it. */
  executedRunId?: string;
}

/**
 * not_found: no such effect in this thread of this user (another user's or thread's effect looks
 * the same). status: the effect is not in a status `to` may follow. fingerprint_mismatch: the
 * stored arguments differ from the ones about to run.
 */
export type TransitionEffectResult =
  | { ok: true; effect: ExternalEffect }
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: "status" | "fingerprint_mismatch"; effect: ExternalEffect };

/**
 * Compare-and-set along contracts EFFECT_TRANSITIONS: sets `to` only while the effect's status
 * is one `to` may follow (and the fingerprint matches, when given). Of concurrent writers exactly
 * one wins; a miss writes nothing.
 */
export async function transitionEffect(
  db: Db | DbTransaction,
  input: TransitionEffectInput,
): Promise<TransitionEffectResult> {
  const sources = effectSources(input.to).filter((status) => !input.from || input.from.includes(status));
  const scope = and(
    eq(externalEffects.id, input.effectId),
    eq(externalEffects.threadId, input.threadId),
    eq(externalEffects.userId, input.userId),
  );
  if (sources.length > 0) {
    const [effect] = await db
      .update(externalEffects)
      .set({
        status: input.to,
        updatedAt: sql`now()`,
        ...(input.executedRunId !== undefined ? { executedRunId: input.executedRunId } : {}),
      })
      .where(
        and(
          scope,
          inArray(externalEffects.status, sources),
          input.argsFingerprint !== undefined
            ? eq(externalEffects.argsFingerprint, input.argsFingerprint)
            : undefined,
        ),
      )
      .returning();
    if (effect) return { ok: true, effect };
  }
  const [current] = await db.select().from(externalEffects).where(scope).limit(1);
  if (!current) return { ok: false, reason: "not_found" };
  const fingerprintDiffers =
    input.argsFingerprint !== undefined && current.argsFingerprint !== input.argsFingerprint;
  return {
    ok: false,
    reason: fingerprintDiffers && sources.includes(current.status) ? "fingerprint_mismatch" : "status",
    effect: current,
  };
}

/**
 * At startup, before any run: an effect still "executing" was running when the process died, and
 * its outcome is unknown, so it becomes "uncertain" and is never replayed. Correct only while one
 * process runs tools. Returns how many changed.
 */
export async function markExecutingEffectsUncertain(db: Db): Promise<number> {
  const changed = await db
    .update(externalEffects)
    .set({ status: "uncertain", updatedAt: sql`now()` })
    .where(eq(externalEffects.status, "executing"))
    .returning({ id: externalEffects.id });
  return changed.length;
}

import { actorAccessCondition, lockActorAccess } from "./actor-access.ts";
import { activeBotAccessCondition, botAccessCondition, hasMemberProvider } from "./host-access.ts";
import { and, eq, gt, inArray, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import type { ComputerProviderKind, ComputerState, ComputerStopReason, RunLease } from "@ownbot/contracts";
import type { Db, DbTransaction } from "../client.ts";
import { type BotComputerRow, botComputers, bots, threads, users } from "../schema.ts";
import { insertAuditEvent } from "./audit.ts";
import { hasRunLease } from "./run-fence.ts";

/** What one lifecycle claim holds: the row as claimed, and the lease that writes to it need. */
export interface ComputerClaim {
  row: BotComputerRow;
  owner: string;
  fence: number;
}

const where = (scope: { userId: string; botId: string }) => and(eq(botComputers.userId, scope.userId), eq(botComputers.botId, scope.botId));
const held = (claim: { owner: string; fence: number }) => and(eq(botComputers.leaseOwner, claim.owner), eq(botComputers.fence, claim.fence));

type ComputerAccess = { userId: string; botId: string; teamAccess?: true; ownerStart?: true };

async function lockComputerBotAccess(tx: DbTransaction, input: ComputerAccess, active = false): Promise<boolean> {
  // Grant updates and offboarding lock the actor row before the advisory lock.
  if (input.teamAccess) await tx.select({ id: users.id }).from(users).where(eq(users.id, input.userId)).for("share");
  if (!await lockActorAccess(tx, input.userId)) return false;
  const access = input.teamAccess ? activeBotAccessCondition(input.userId) : input.ownerStart
    ? and(eq(bots.userId, input.userId), isNull(bots.archivedAt))
    : and(botAccessCondition(input.userId), active ? isNull(bots.archivedAt) : undefined);
  const [bot] = await tx.select({ id: bots.id, memberPrivate: bots.memberPrivate, provider: bots.provider }).from(bots)
    .where(and(eq(bots.id, input.botId), access)).for("share");
  if (!bot) return false;
  return !input.teamAccess || !bot.memberPrivate || (!!bot.provider && await hasMemberProvider(tx, bot.provider, "share"));
}

/**
 * Claims the bot's computer for one operation in one transaction holding the
 * row: "busy" while another live lease holds it, "not_found" when the bot is not the user's.
 * Otherwise the fence goes up (a computer refuses an older one) and the lease is this owner's;
 * from stopped, error or dirty, or another provider, the generation goes up too and the state is booting
 * (a new computer, a new token). Ids come from the server, never from a client.
 */
export async function claimBotComputer(
  db: Db,
  input: { userId: string; botId: string; owner: string; providerKind: ComputerProviderKind; leaseMs: number; now?: Date; ownerStart?: true; teamAccess?: true; jobGeneration?: number },
): Promise<ComputerClaim | "busy" | "not_found" | "warm"> {
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    if (!await lockComputerBotAccess(tx, input)) return "not_found";
    if (input.jobGeneration === undefined) await tx.insert(botComputers).values({ userId: input.userId, botId: input.botId, providerKind: input.providerKind }).onConflictDoNothing();
    const [current] = await tx.select().from(botComputers).where(where(input)).for("update");
    if (!current) return "not_found";
    if (input.jobGeneration !== undefined && (current.generation !== input.jobGeneration || current.state !== "running" ||
        current.providerKind !== input.providerKind || !current.providerRef || current.dirty ||
        (current.leaseUntil && current.leaseUntil <= now))) return "not_found";
    if (current.leaseOwner !== null && current.leaseUntil !== null && current.leaseUntil > now) return "busy";
    if (input.ownerStart && !input.teamAccess && current.state === "running" && current.providerKind === input.providerKind &&
        current.providerRef && !current.dirty && current.leaseOwner === null) {
      await tx.update(botComputers).set({ lastUsedAt: sql`greatest(${botComputers.lastUsedAt}, ${now.toISOString()}::timestamptz)` })
        .where(where(input));
      return "warm";
    }
    // A dirty computer (left processes, or held a session a taken-over claim could not remove) is
    // never handed on: the new generation makes the supervisor replace it before anything runs.
    const fresh = isInactiveComputer(current.state) || current.state === "suspending" || current.state === "error" ||
      current.dirty || (input.ownerStart && current.leaseOwner !== null) || current.providerKind !== input.providerKind;
    const [row] = await tx
      .update(botComputers)
      .set({
        fence: current.fence + 1,
        leaseOwner: input.owner,
        leaseUntil: new Date(now.getTime() + input.leaseMs),
        updatedAt: now,
        ...(fresh ? { generation: current.generation + 1, state: "booting" as const, providerKind: input.providerKind, providerRef: null, dirty: false, firewallRequired: false } : {}),
      })
      .where(where(input))
      .returning();
    return { row: row!, owner: input.owner, fence: row!.fence };
  });
}

/** Extends a live agent claim under the same run lease and access checks, without changing its fence or generation. */
export async function renewBotComputerLease(db: Db, input: Omit<ComputerAccess, "ownerStart"> & {
  owner: string; fence: number; generation: number; runLease: RunLease; leaseMs: number;
  authorityExpiresAt: number; now?: () => Date; signal: AbortSignal;
}): Promise<number | undefined> {
  const { runLease } = input;
  if (runLease.userId !== input.userId) return;
  return db.transaction(async (tx) => {
    const [thread] = await tx.select({ id: threads.id }).from(threads).where(and(
      eq(threads.id, runLease.threadId), eq(threads.userId, input.userId), eq(threads.botId, input.botId),
    )).for("update");
    if (!thread || !await lockComputerBotAccess(tx, input, true) || !await hasRunLease(tx, runLease, { allowStop: false })) return;
    const claim = and(where(input), held(input), eq(botComputers.generation, input.generation),
      eq(botComputers.state, "running"), eq(botComputers.dirty, false));
    const [current] = await tx.select({ leaseUntil: botComputers.leaseUntil }).from(botComputers).where(claim).for("update");
    if (!current || !await hasRunLease(tx, runLease, { allowStop: false })) return;
    const now = input.now?.() ?? new Date();
    const issuedAt = now.getTime();
    if (input.signal.aborted || issuedAt >= input.authorityExpiresAt || !current.leaseUntil || current.leaseUntil <= now) return;
    const leaseUntil = new Date(issuedAt + input.leaseMs);
    if (leaseUntil > current.leaseUntil) await tx.update(botComputers).set({ leaseUntil, updatedAt: now }).where(claim);
    return issuedAt;
  });
}

/** Reserves an existing owner's workspace before any supervisor maintenance can affect it. */
export async function claimBotComputerForMaintenance(db: Db, input: {
  userId: string; botId: string; owner: string; leaseMs: number; now: Date;
}): Promise<ComputerClaim | "busy" | "not_found"> {
  return db.transaction(async (tx) => {
    if (!await lockActorAccess(tx, input.userId)) return "not_found";
    const [bot] = await tx.select({ id: bots.id }).from(bots).where(and(
      eq(bots.id, input.botId), eq(bots.userId, input.userId), isNull(bots.archivedAt),
    )).for("share");
    if (!bot) return "not_found";
    const [current] = await tx.select().from(botComputers).where(where(input)).for("update");
    if (!current || current.providerKind !== "docker") return "not_found";
    if (current.leaseOwner && current.leaseUntil && current.leaseUntil > input.now) return "busy";
    const fence = current.fence + 1;
    await tx.update(botComputers).set({
      leaseOwner: input.owner, leaseUntil: new Date(input.now.getTime() + input.leaseMs),
      fence, state: "suspending", updatedAt: input.now,
    }).where(where(input));
    return { owner: input.owner, row: current, fence };
  });
}

/** Hands a successful workspace maintenance reservation to the usual fenced provisioning path. */
export async function bootMaintainedBotComputer(db: Db, input: WorkspaceClaim & { leaseMs: number }): Promise<ComputerClaim | undefined> {
  const [row] = await db.update(botComputers).set({ state: "booting", providerRef: null, dirty: false, firewallRequired: false,
    generation: input.generation + 1, updatedAt: input.now, leaseUntil: new Date(input.now.getTime() + input.leaseMs),
    ...workspaceCheckpoint(input.now),
  }).where(workspaceClaim(input)).returning();
  return row && { row, owner: input.owner, fence: input.fence };
}

function isInactiveComputer(state: ComputerState) {
  return state === "stopped" || state === "suspended";
}

/** Refresh only a live computer. The update serializes with the final idle decision. */
export async function touchRunningBotComputer(db: Db, scope: { userId: string; botId: string; now?: Date }): Promise<void> {
  const now = scope.now ?? new Date();
  await db.update(botComputers).set({ lastUsedAt: sql`greatest(${botComputers.lastUsedAt}, ${now.toISOString()}::timestamptz)` })
    .where(and(where(scope), eq(botComputers.state, "running"), eq(botComputers.dirty, false), isNotNull(botComputers.providerRef)));
}

/** The bot's computer row, or undefined when it never had one. Scoped by user. */
export async function getBotComputer(db: Db, scope: { userId: string; botId: string }): Promise<BotComputerRow | undefined> {
  const [row] = await db.select().from(botComputers).where(where(scope)).limit(1);
  return row;
}

/** Records what the claim's operation found (state, provider ref, dirty); false when the claim was lost. */
export async function recordBotComputer(
  db: Db,
  input: { userId: string; botId: string; owner: string; fence: number; state: ComputerState; providerRef?: string; dirty?: boolean; used?: boolean; firewallRequired?: boolean; now?: Date },
): Promise<boolean> {
  const now = input.now ?? new Date();
  const updated = await db
    .update(botComputers)
    .set({
      state: input.state,
      firewallRequired: input.state === "error" && input.firewallRequired === true,
      updatedAt: now,
      ...(input.providerRef !== undefined ? { providerRef: input.providerRef } : {}),
      ...(input.dirty !== undefined ? { dirty: input.dirty } : {}),
      ...(input.used ? { lastUsedAt: now } : {}),
    })
    .where(and(where(input), held(input)))
    .returning({ id: botComputers.id });
  return updated.length > 0;
}

type WorkspaceClaim = { userId: string; botId: string; owner: string; fence: number; generation: number; now: Date };

const workspaceClaim = (input: WorkspaceClaim) => and(
  where(input), held(input), eq(botComputers.generation, input.generation), actorAccessCondition(input.userId), gt(botComputers.leaseUntil, input.now),
);

const workspaceCheckpoint = (now: Date) => ({
  workspacePending: false,
  workspaceRevision: sql`${botComputers.workspaceRevision} + 1`,
  workspaceCheckpointAt: now,
});

/** Register potential writes before dispatch, so a worker crash cannot lose the checkpoint. */
export async function markBotComputerWorkspacePending(db: Db, input: WorkspaceClaim): Promise<boolean> {
  const rows = await db.update(botComputers).set({ workspacePending: true })
    .where(workspaceClaim(input)).returning({ id: botComputers.id });
  return rows.length > 0;
}

/** Owner terminal sessions can write without a run claim. Their generation scopes the marker. */
export async function markTerminalWorkspacePending(db: Db | DbTransaction, input: { userId: string; botId: string; generation: number }): Promise<void> {
  await db.update(botComputers).set({ workspacePending: true, lastUsedAt: sql`greatest(${botComputers.lastUsedAt}, now())` }).where(and(
    where(input), eq(botComputers.generation, input.generation), inArray(botComputers.state, ["running", "suspending"]),
  ));
}

/** Commit metadata for the persistent volume atomically, consuming the pending marker. */
export async function checkpointBotComputerWorkspace(db: Db, input: WorkspaceClaim): Promise<boolean> {
  const rows = await db.update(botComputers).set(workspaceCheckpoint(input.now))
    .where(and(workspaceClaim(input), eq(botComputers.workspacePending, true))).returning({ id: botComputers.id });
  return rows.length > 0;
}

/**
 * Ends the claim's lease; a stopped computer is recorded stopped. False when the claim was lost, or,
 * with `onlyClean`, when the row is dirty (the caller then decides the stop under the row lock).
 */
export async function releaseBotComputer(
  db: Db,
  input: { userId: string; botId: string; owner: string; fence: number; stopped?: boolean; suspended?: boolean; onlyClean?: boolean; preserveActivity?: boolean; now?: Date },
): Promise<boolean> {
  const now = input.now ?? new Date();
  const updated = await db
    .update(botComputers)
    .set({
      leaseOwner: null, leaseUntil: null, updatedAt: now,
      ...(input.preserveActivity ? {} : { lastUsedAt: sql`greatest(${botComputers.lastUsedAt}, ${now.toISOString()}::timestamptz)` }),
      ...(input.stopped ? { state: input.suspended ? "suspended" as const : "stopped" as const, providerRef: null, dirty: false } : {}),
    })
    .where(and(where(input), held(input), input.onlyClean ? eq(botComputers.dirty, false) : undefined))
    .returning({ id: botComputers.id });
  return updated.length > 0;
}

/**
 * Decides under the row lock whether the current claim holder may remove the computer. The holder
 * records the audit event before removal.
 * - The claim was taken over (another owner or a newer fence): "lost". Nothing is stopped; when
 *   the claim wanted a stop of the generation the row still runs, the row is marked dirty so its
 *   holder, or the reaper, removes it.
 * - Held, and `reason` given or the row is dirty (a lost claim marked it): "stop". A
 *   sandbox.computer_stopped audit row is written and the lease extended by `leaseMs` (no one can
 *   claim the row while the provider stops it), in this transaction, before the caller stops.
 * - Held, nothing to remove: "keep".
 */
export async function beginBotComputerStop(
  db: Db,
  input: {
    userId: string;
    botId: string;
    owner: string;
    fence: number;
    generation: number;
    reason: ComputerStopReason | null;
    idleBefore?: Date;
    /** The run whose operation ends, when there is one. */
    run?: { threadId: string; runId: string };
    leaseMs: number;
    now?: Date;
  },
): Promise<{ status: "stop"; reason: ComputerStopReason } | { status: "keep" } | { status: "lost" }> {
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    const [current] = await tx.select().from(botComputers).where(where(input)).for("update");
    if (!current) return { status: "lost" } as const;
    if (current.generation !== input.generation || current.leaseOwner !== input.owner || current.fence !== input.fence) {
      if (input.reason !== null && current.generation === input.generation && !isInactiveComputer(current.state) && !current.dirty) {
        await tx.update(botComputers).set({ dirty: true, updatedAt: now }).where(where(input));
      }
      return { status: "lost" } as const;
    }
    if (!current.leaseUntil || current.leaseUntil <= now) return { status: "lost" } as const;
    const reason = current.dirty && (input.reason === null || input.reason === "idle") ? "dirty" : input.reason;
    if (reason === null) return { status: "keep" } as const;
    const graceful = reason === "idle" || reason === "owner";
    if ((graceful || reason === "dirty") && current.workspacePending) {
      // The workspace is a local volume. Commit pending metadata under the same lock as the activity check.
      await tx.update(botComputers).set(workspaceCheckpoint(now)).where(where(input));
    }
    if (reason === "idle" && current.state === "running" && input.idleBefore &&
        current.lastUsedAt && current.lastUsedAt > input.idleBefore) return { status: "keep" } as const;
    await tx.update(botComputers).set({
      leaseUntil: new Date(now.getTime() + input.leaseMs),
      updatedAt: now,
      ...(graceful ? { state: "suspending" as const } : {}),
    }).where(where(input));
    await insertAuditEvent(tx, {
      userId: input.userId,
      botId: input.botId,
      threadId: input.run?.threadId ?? null,
      runId: input.run?.runId ?? null,
      toolCallId: null,
      initiatorKind: reason === "owner" ? "person" : "system",
      eventType: "sandbox.computer_stopped",
      action: "sandbox.computer_stop",
      intent: "write",
      target: { computerGeneration: String(current.generation), stopReason: reason },
      decision: "allow",
      decisionSource: reason === "owner" ? "user_request" : "lifecycle",
      ruleId: null,
      ruleLabel: null,
      carriedOut: true,
      decidedEventId: null,
      errorName: null,
    });
    return { status: "stop", reason } as const;
  });
}

/**
 * Claims the bot's computer to remove it now (a revoked network policy): "none" when it has no
 * computer (no row, or stopped), "busy" while a live lease holds it (left as it is). Otherwise the
 * fence goes up, so the computer refuses any older operation, and the lease is this owner's; the
 * generation is unchanged. Scoped by user.
 */
export async function claimBotComputerForRemoval(
  db: Db,
  input: { userId: string; botId: string; owner: string; leaseMs: number; revokeGeneration?: number; now?: Date },
): Promise<ComputerClaim | "busy" | "none"> {
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    const [current] = await tx.select().from(botComputers).where(where(input)).for("update");
    if (!current || isInactiveComputer(current.state)) return "none";
    // Web access changes revoke the old generation, including a lease that is still active.
    if (input.revokeGeneration !== undefined) {
      if (current.generation !== input.revokeGeneration || !current.dirty) return "none";
    } else if (current.leaseOwner !== null && current.leaseUntil !== null && current.leaseUntil > now) {
      return "busy";
    }
    const [row] = await tx
      .update(botComputers)
      .set({ fence: current.fence + 1, leaseOwner: input.owner, leaseUntil: new Date(now.getTime() + input.leaseMs), updatedAt: now })
      .where(where(input))
      .returning();
    return { row: row!, owner: input.owner, fence: row!.fence };
  });
}

/**
 * The worker sweep claims idle computers, expired claims and dirty computers with no live lease.
 * It skips locked rows and bumps each fence so an old worker cannot write to the claimed row.
 */
export async function claimIdleBotComputers(
  db: Db,
  input: { owner: string; idleBefore: Date; leaseMs: number; limit: number; now?: Date;
    exited?: readonly { providerRef: string; botId: string; generation: number }[] },
): Promise<ComputerClaim[]> {
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    const due = await tx
      .select({ id: botComputers.id })
      .from(botComputers)
      .where(and(
        inArray(botComputers.state, ["booting", "running", "suspending", "error"]),
        or(isNull(botComputers.leaseUntil), lte(botComputers.leaseUntil, now)),
        // Expired claims can own a partially launched runtime even before a ref was recorded.
        or(isNotNull(botComputers.leaseOwner), eq(botComputers.dirty, true), eq(botComputers.state, "suspending"),
          ...input.exited?.map(({ providerRef, botId, generation }) => and(
            eq(botComputers.providerKind, "docker"), eq(botComputers.providerRef, providerRef),
            eq(botComputers.botId, botId), eq(botComputers.generation, generation),
          )) ?? [],
          lte(sql`coalesce(${botComputers.lastUsedAt}, ${botComputers.updatedAt})`, input.idleBefore.toISOString())),
      ))
      .limit(input.limit)
      .for("update", { skipLocked: true });
    if (due.length === 0) return [];
    const rows = await tx
      .update(botComputers)
      .set({
        fence: sql`${botComputers.fence} + 1`, leaseOwner: input.owner, leaseUntil: new Date(now.getTime() + input.leaseMs), updatedAt: now,
        dirty: sql`${botComputers.dirty} or (${botComputers.leaseOwner} is not null and ${botComputers.state} <> 'suspending')`,
      })
      .where(inArray(botComputers.id, due.map((entry) => entry.id)))
      .returning();
    return rows.map((row) => ({ row, owner: input.owner, fence: row.fence }));
  });
}

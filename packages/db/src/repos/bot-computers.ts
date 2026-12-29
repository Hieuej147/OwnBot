import { actorAccessCondition, lockActorAccess } from "./actor-access.ts";
import { activeBotAccessCondition, botAccessCondition } from "./host-access.ts";
import { and, eq, gt, inArray, isNotNull, isNull, lte, or, sql, type SQL } from "drizzle-orm";
import type { ComputerProviderKind, ComputerState, ComputerStopReason, PersonalProviderHome, ProviderId, RunLease } from "@ownbot/contracts";
import { canAdmitComputerSession, type ComputerSessionLane } from "@ownbot/contracts";
import type { Db, DbTransaction } from "../client.ts";
import { type BotComputerRow, botComputers, botComputerSessions, bots, threads, users } from "../schema.ts";
import { insertAuditEvent } from "./audit.ts";
import { hasRunLease, recordRunExecutionStart } from "./run-fence.ts";
import { recordAdmissionRefusal } from "./run-metrics.ts";
import { personalProviderHome, reserveProviderAccountWriter, type ProviderAccountScope } from "./provider-accounts.ts";
import { checkComputerResource, holdComputerResource, type ComputerResourceClaim, type ComputerResourceInUse, type ComputerResourceRequest } from "./bot-computer-resources.ts";

/** What one lifecycle claim holds: the row as claimed, and the lease that writes to it need. */
export interface ComputerClaim {
  row: BotComputerRow;
  owner: string;
  fence: number;
}

const where = (scope: { userId: string; botId: string }) => and(eq(botComputers.userId, scope.userId), eq(botComputers.botId, scope.botId));
const held = (claim: { owner: string; fence: number }) => and(eq(botComputers.leaseOwner, claim.owner), eq(botComputers.fence, claim.fence));

type ComputerAccess = { userId: string; botId: string; teamAccess?: true; ownerStart?: true };
type ComputerScope = Pick<ComputerAccess, "userId" | "botId">;
const sessionScope = (scope: ComputerScope) => and(eq(botComputerSessions.userId, scope.userId), eq(botComputerSessions.botId, scope.botId));
const liveSessionExists = (now: Date) => sql`exists (select 1 from ${botComputerSessions}
  where ${eq(botComputerSessions.userId, botComputers.userId)} and ${eq(botComputerSessions.botId, botComputers.botId)}
  and ${gt(botComputerSessions.leaseUntil, now)})`;

async function liveSessions(tx: DbTransaction, scope: ComputerScope, now: Date) {
  await tx.delete(botComputerSessions).where(and(sessionScope(scope), lte(botComputerSessions.leaseUntil, now)));
  return tx.select().from(botComputerSessions).where(sessionScope(scope));
}

/** Block admission immediately and retain a durable removal request if the supervisor is unavailable. */
export async function invalidateBotComputers(tx: DbTransaction, scope: SQL) {
  return tx.update(botComputers).set({ dirty: true, revocationPending: true, updatedAt: sql`clock_timestamp()` })
    .where(and(scope, inArray(botComputers.state, ["booting", "running", "suspending", "error"])))
    .returning({ userId: botComputers.userId, botId: botComputers.botId, generation: botComputers.generation });
}

export async function pendingComputerRevocations(db: Db, input: { userId: string; botId?: string }) {
  return db.select({ userId: botComputers.userId, botId: botComputers.botId, revokeGeneration: botComputers.generation })
    .from(botComputers).where(and(eq(botComputers.userId, input.userId), eq(botComputers.revocationPending, true),
      input.botId ? eq(botComputers.botId, input.botId) : undefined));
}

async function takeLifecycleHold(tx: DbTransaction, current: BotComputerRow, input: {
  owner: string; now: Date; leaseMs: number;
}, values: Partial<BotComputerRow> = {}): Promise<ComputerClaim> {
  const [row] = await tx.update(botComputers).set({
    ...values, fence: current.fence + 1, leaseOwner: input.owner,
    leaseUntil: new Date(input.now.getTime() + input.leaseMs), updatedAt: input.now,
  }).where(where(current)).returning();
  return { row: row!, owner: input.owner, fence: row!.fence };
}

function needsBoot(current: BotComputerRow, providerKind: ComputerProviderKind): boolean {
  return current.state !== "running" || !current.providerRef ||
    current.dirty || current.leaseOwner !== null || current.providerKind !== providerKind;
}

function bootValues(row: BotComputerRow, providerKind: ComputerProviderKind): Partial<BotComputerRow> {
  return { generation: row.generation + 1, state: "booting", providerKind, providerRef: null,
    dirty: false, firewallRequired: false, sessionCapacity: null };
}

export interface ComputerSessionClaim {
  id: string;
  row: BotComputerRow;
}
type SessionAdmission = ComputerAccess & {
  id: string; runId?: string; lane: ComputerSessionLane; cliLimit: number;
  providerKind: ComputerProviderKind; leaseMs: number; now: Date;
  jobGeneration?: number; replace?: boolean;
  runLease?: RunLease;
  providerAccount?: { provider: ProviderId; revision?: number; leaseMs: number };
};
type SessionAdmissionResult =
  ({ kind: "session"; session: ComputerSessionClaim } | { kind: "boot"; claim: ComputerClaim }) & {
    resource?: ComputerResourceClaim;
    account?: { scope: ProviderAccountScope; writer: string; personalHome?: PersonalProviderHome };
  };
type AdmissionRefusal = "busy" | "not_found" | "provider_busy" | "provider_unavailable" | "run_lost";

async function insertSession(tx: DbTransaction, row: BotComputerRow, input: SessionAdmission): Promise<ComputerSessionClaim> {
  await tx.insert(botComputerSessions).values({
    ...whereSessionEpoch(row), id: input.id, lane: input.lane, runId: input.runId,
    createdAt: input.now, leaseUntil: new Date(input.now.getTime() + input.leaseMs),
  });
  return { row, id: input.id };
}

function whereSessionEpoch(row: BotComputerRow) {
  return { userId: row.userId, botId: row.botId, generation: row.generation, fence: row.fence };
}

/** Admission and lifecycle mutations serialize on the same computer row. */
export function admitBotComputerSession(db: Db, input: SessionAdmission): Promise<SessionAdmissionResult | AdmissionRefusal>;
export function admitBotComputerSession(db: Db, input: SessionAdmission, resource: ComputerResourceRequest | undefined):
  Promise<SessionAdmissionResult | ComputerResourceInUse | AdmissionRefusal>;
export async function admitBotComputerSession(db: Db, input: SessionAdmission, resource?: ComputerResourceRequest):
  Promise<SessionAdmissionResult | ComputerResourceInUse | AdmissionRefusal> {
  const result = await db.transaction(async (tx) => {
    if (input.runLease) {
      if (input.runLease.runId !== input.runId || !await lockComputerRunAccess(tx, input, input.runLease)) return "run_lost";
    } else if (!await lockComputerBotAccess(tx, input, true)) return "not_found";
    if (input.jobGeneration === undefined) await tx.insert(botComputers).values({
      userId: input.userId, botId: input.botId, providerKind: input.providerKind,
    }).onConflictDoNothing();
    const [row] = await tx.select().from(botComputers).where(where(input)).for("update");
    if (!row) return "not_found";
    const boot = needsBoot(row, input.providerKind);
    const bootBlocked = row.revocationPending || !!row.leaseUntil && row.leaseUntil > input.now;
    const sessions = await liveSessions(tx, row, input.now);
    const target = boot && !bootBlocked && !sessions.length ? { ...row, generation: row.generation + 1 } : row;
    const checked = resource ? await checkComputerResource(tx, target, resource) : undefined;
    if (checked === "busy") return { deferred: "computer_resource" } as const;
    if (checked === "not_found" || checked && "kind" in checked) return checked;
    const hold = (computer: BotComputerRow) => resource ? holdComputerResource(tx, computer, resource, checked?.previous) : undefined;
    if (bootBlocked) return { deferred: "computer_lifecycle" } as const;
    if (input.jobGeneration !== undefined && (row.generation !== input.jobGeneration || boot)) return "not_found";
    const needsLifecycleHold = boot || input.replace;
    const limit = Math.min(input.cliLimit, row.sessionCapacity ?? 1);
    if (needsLifecycleHold ? sessions.length > 0 : !canAdmitComputerSession(input.lane, sessions, input.now, limit, row.sessionCapacity !== null)) {
      return { deferred: needsLifecycleHold ? "computer_lifecycle" : "computer_capacity" } as const;
    }
    if (input.runLease && !await hasRunLease(tx, input.runLease, { allowStop: false })) return "run_lost";

    let account: SessionAdmissionResult["account"];
    if (input.providerAccount) {
      const { provider, revision, leaseMs } = input.providerAccount;
      const scope = { userId: input.userId, provider };
      const reserved = await reserveProviderAccountWriter(tx, scope, revision, new Date(input.now.getTime() + leaseMs), input.now, "try");
      if (reserved === "busy") return { deferred: "provider_writer" } as const;
      if (reserved === "unavailable") return "provider_unavailable";
      account = { scope, writer: reserved.writer, ...(revision === undefined ? {} : { personalHome: personalProviderHome(reserved.account) }) };
    }
    if (input.runLease) await recordRunExecutionStart(tx, input.runLease);
    if (needsLifecycleHold) {
      const claim = await takeLifecycleHold(tx, row, { ...input, owner: input.id }, boot ? bootValues(row, input.providerKind) : {});
      return { kind: "boot" as const, claim, resource: await hold(claim.row), ...(account ? { account } : {}) };
    }
    return { kind: "session" as const, session: await insertSession(tx, row, input), resource: await hold(row), ...(account ? { account } : {}) };
  });
  if (typeof result === "object" && "deferred" in result && result.deferred !== undefined) {
    recordAdmissionRefusal(result.deferred);
    return result.deferred === "provider_writer" ? "provider_busy" : "busy";
  }
  if (result === "provider_unavailable") recordAdmissionRefusal(result);
  if (result === "run_lost") recordAdmissionRefusal("run_lease");
  return result;
}

/** Older images reuse a run's existing CLI session for tools. */
export async function holdResourceInComputerSession(db: Db, input: ComputerAccess, session: ComputerSessionClaim, request: ComputerResourceRequest):
  Promise<ComputerResourceClaim | ComputerResourceInUse | "busy" | "not_found"> {
  if (session.row.userId !== input.userId || session.row.botId !== input.botId) return "not_found";
  return db.transaction(async (tx) => {
    if (!await lockComputerBotAccess(tx, input, true)) return "not_found";
    const [row] = await tx.select().from(botComputers).where(sessionEpoch(session)).for("update");
    if (!row) return "not_found";
    const [live] = await tx.select({ id: botComputerSessions.id }).from(botComputerSessions)
      .where(and(currentSession(session, request.now()), eq(botComputerSessions.runId, request.runId)));
    if (!live) return "not_found";
    const checked = await checkComputerResource(tx, row, request);
    if (checked === "busy" || checked === "not_found" || "kind" in checked) return checked;
    return holdComputerResource(tx, row, request, checked.previous);
  });
}

export async function startBootedBotComputerSession(db: Db, input: SessionAdmission & {
  claim: ComputerClaim; sessionCapacity?: number;
}): Promise<ComputerSessionClaim | undefined> {
  return db.transaction(async (tx) => {
    if (input.runLease ? !await lockComputerRunAccess(tx, input, input.runLease) : !await lockComputerBotAccess(tx, input, true)) return;
    const [row] = await tx.update(botComputers).set({
      leaseOwner: null, leaseUntil: null, sessionCapacity: input.sessionCapacity ?? null,
    }).where(and(workspaceClaim({ ...input, owner: input.claim.owner, fence: input.claim.fence,
      generation: input.claim.row.generation }), eq(botComputers.state, "running"), eq(botComputers.dirty, false))).returning();
    if (row) return insertSession(tx, row, input);
  });
}

function currentSession(claim: ComputerSessionClaim, now: Date) {
  return and(sessionScope(claim.row), eq(botComputerSessions.id, claim.id), eq(botComputerSessions.generation, claim.row.generation),
    eq(botComputerSessions.fence, claim.row.fence), gt(botComputerSessions.leaseUntil, now));
}

function sessionEpoch(claim: ComputerSessionClaim) {
  return and(where(claim.row), eq(botComputers.generation, claim.row.generation), eq(botComputers.fence, claim.row.fence),
    isNull(botComputers.leaseOwner), eq(botComputers.revocationPending, false), eq(botComputers.state, "running"));
}

export async function markSessionWorkspacePending(db: Db, claim: ComputerSessionClaim, input: ComputerAccess & { now: Date; runLease?: RunLease }): Promise<boolean> {
  if (claim.row.userId !== input.userId || claim.row.botId !== input.botId) return false;
  return db.transaction(async (tx) => {
    if (input.runLease ? !await lockComputerRunAccess(tx, input, input.runLease) : !await lockComputerBotAccess(tx, input, true)) return false;
    const [row] = await tx.select().from(botComputers).where(sessionEpoch(claim)).for("update");
    if (!row) return false;
    const [live] = await tx.select().from(botComputerSessions).where(and(currentSession(claim, input.now),
      input.runLease ? eq(botComputerSessions.runId, input.runLease.runId) : undefined));
    if (!live) return false;
    if (input.runLease && !await hasRunLease(tx, input.runLease, { allowStop: false })) return false;
    await tx.update(botComputers).set({ workspacePending: true }).where(where(row));
    return true;
  });
}

/** Retire this session. Only the last live session may checkpoint or acquire the dirty stop hold. */
export async function endBotComputerSession(db: Db, claim: ComputerSessionClaim, input: {
  dirty: boolean; unconfirmed?: boolean; now: Date; stopLeaseMs: number; preserveActivity?: boolean;
}): Promise<ComputerClaim | undefined> {
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(botComputers).where(sessionEpoch(claim)).for("update");
    if (!row) return;
    const [ended] = await tx.delete(botComputerSessions).where(currentSession(claim, input.now)).returning();
    const remaining = await liveSessions(tx, row, input.now);
    // One session's Stop or lost connection must not close admission while others still work here.
    const dirty = row.dirty || input.dirty || (input.unconfirmed === true && remaining.length === 0);
    if (!ended && !input.dirty) return;
    const values = {
      dirty, updatedAt: input.now,
      ...(input.preserveActivity ? {} : { lastUsedAt: sql`greatest(${botComputers.lastUsedAt}, ${input.now.toISOString()}::timestamptz)` }),
      ...(remaining.length === 0 && row.workspacePending ? workspaceCheckpoint(input.now) : {}),
    };
    await tx.update(botComputers).set(values).where(where(row));
    if (remaining.length === 0 && dirty) return takeLifecycleHold(tx, row, {
      owner: claim.id, now: input.now, leaseMs: input.stopLeaseMs,
    });
  });
}

async function lockComputerBotAccess(tx: DbTransaction, input: ComputerAccess, active = false): Promise<boolean> {
  // Grant updates and offboarding lock the actor row before the advisory lock.
  if (input.teamAccess) await tx.select({ id: users.id }).from(users).where(eq(users.id, input.userId)).for("share");
  if (!await lockActorAccess(tx, input.userId)) return false;
  const access = input.teamAccess ? activeBotAccessCondition(input.userId) : input.ownerStart
    ? and(eq(bots.userId, input.userId), isNull(bots.archivedAt))
    : and(botAccessCondition(input.userId), active ? isNull(bots.archivedAt) : undefined);
  const [bot] = await tx.select({ id: bots.id }).from(bots)
    .where(and(eq(bots.id, input.botId), access)).for("share");
  return bot !== undefined;
}

async function lockComputerRunAccess(tx: DbTransaction, input: ComputerAccess, runLease: RunLease): Promise<boolean> {
  if (input.userId !== runLease.userId) return false;
  const [thread] = await tx.select({ id: threads.id }).from(threads).where(and(
    eq(threads.id, runLease.threadId), eq(threads.userId, input.userId), eq(threads.botId, input.botId),
  )).for("update");
  return Boolean(thread) && await lockComputerBotAccess(tx, input, true) && await hasRunLease(tx, runLease, { allowStop: false });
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
  input: { userId: string; botId: string; owner: string; providerKind: ComputerProviderKind; leaseMs: number; now?: Date; ownerStart?: true; teamAccess?: true },
): Promise<ComputerClaim | "busy" | "not_found" | "warm"> {
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    if (!await lockComputerBotAccess(tx, input)) return "not_found";
    await tx.insert(botComputers).values({ userId: input.userId, botId: input.botId, providerKind: input.providerKind }).onConflictDoNothing();
    const [current] = await tx.select().from(botComputers).where(where(input)).for("update");
    if (!current) return "not_found";
    if (current.revocationPending) return "busy";
    if (current.leaseOwner !== null && current.leaseUntil !== null && current.leaseUntil > now) return "busy";
    if (input.ownerStart && !input.teamAccess && current.state === "running" && current.providerKind === input.providerKind &&
        current.providerRef && !current.dirty && current.leaseOwner === null) {
      await tx.update(botComputers).set({ lastUsedAt: sql`greatest(${botComputers.lastUsedAt}, ${now.toISOString()}::timestamptz)` })
        .where(where(input));
      return "warm";
    }
    // A dirty computer (left processes, or held a session a taken-over claim could not remove) is
    // never handed on: the new generation makes the supervisor replace it before anything runs.
    if ((await liveSessions(tx, current, now)).length) return "busy";
    return takeLifecycleHold(tx, current, { ...input, now }, needsBoot(current, input.providerKind) ? bootValues(current, input.providerKind) : {});
  });
}

/** Extends only this session while its run lease and actor access are current. */
export async function renewBotComputerSession(db: Db, session: ComputerSessionClaim, input: Omit<ComputerAccess, "ownerStart"> & {
  runLease: RunLease; leaseMs: number;
  authorityExpiresAt: number; now?: () => Date; signal: AbortSignal;
}): Promise<number | undefined> {
  const { runLease } = input;
  if (runLease.userId !== input.userId || session.row.userId !== input.userId || session.row.botId !== input.botId) return;
  return db.transaction(async (tx) => {
    if (!await lockComputerRunAccess(tx, input, runLease)) return;
    const [current] = await tx.select({ id: botComputers.id }).from(botComputers).where(sessionEpoch(session)).for("update");
    if (!current || !await hasRunLease(tx, runLease, { allowStop: false })) return;
    const now = input.now?.() ?? new Date();
    const issuedAt = now.getTime();
    if (input.signal.aborted || issuedAt >= input.authorityExpiresAt) return;
    const leaseUntil = new Date(issuedAt + input.leaseMs);
    const [renewed] = await tx.update(botComputerSessions)
      .set({ leaseUntil: sql`greatest(${botComputerSessions.leaseUntil}, ${leaseUntil.toISOString()}::timestamptz)` })
      .where(and(currentSession(session, now), eq(botComputerSessions.runId, runLease.runId))).returning({ id: botComputerSessions.id });
    return renewed ? issuedAt : undefined;
  });
}

/** Reserves an existing owner's workspace before any supervisor maintenance can affect it. */
export async function claimBotComputerForMaintenance(db: Db, input: {
  userId: string; botId: string; owner: string; leaseMs: number; now: Date; providerKind?: "docker" | "kubernetes";
}): Promise<ComputerClaim | "busy" | "not_found"> {
  return db.transaction(async (tx) => {
    if (!await lockActorAccess(tx, input.userId)) return "not_found";
    const [bot] = await tx.select({ id: bots.id }).from(bots).where(and(
      eq(bots.id, input.botId), eq(bots.userId, input.userId), isNull(bots.archivedAt),
    )).for("share");
    if (!bot) return "not_found";
    const [current] = await tx.select().from(botComputers).where(where(input)).for("update");
    if (!current || current.providerKind !== (input.providerKind ?? "docker")) return "not_found";
    if (current.revocationPending) return "busy";
    if (current.leaseOwner && current.leaseUntil && current.leaseUntil > input.now) return "busy";
    if ((await liveSessions(tx, current, input.now)).length) return "busy";
    const claim = await takeLifecycleHold(tx, current, input, { state: "suspending" });
    return { ...claim, row: current };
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
  input: { userId: string; botId: string; owner: string; fence: number; state: ComputerState; providerRef?: string; dirty?: boolean; used?: boolean; firewallRequired?: boolean; sessionCapacity?: number | null; now?: Date },
): Promise<boolean> {
  const now = input.now ?? new Date();
  const updated = await db
    .update(botComputers)
    .set({
      state: input.state,
      firewallRequired: input.state === "error" && input.firewallRequired === true,
      updatedAt: now,
      ...(input.providerRef !== undefined ? { providerRef: input.providerRef } : {}),
      ...(input.sessionCapacity !== undefined ? { sessionCapacity: input.sessionCapacity } : {}),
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

/** Keep a current maintenance hold while the archive is still streaming. */
export async function renewBotComputerMaintenance(db: Db, input: WorkspaceClaim & { leaseMs: number }): Promise<boolean> {
  const rows = await db.update(botComputers)
    .set({ leaseUntil: new Date(input.now.getTime() + input.leaseMs) })
    .where(and(workspaceClaim(input), eq(botComputers.state, "suspending"), eq(botComputers.revocationPending, false)))
    .returning({ id: botComputers.id });
  return rows.length > 0;
}

const workspaceCheckpoint = (now: Date) => ({
  workspacePending: false,
  workspaceRevision: sql`${botComputers.workspaceRevision} + 1`,
  workspaceCheckpointAt: now,
});

/** Owner terminal sessions can write without a run claim. Their generation scopes the marker. */
export async function markTerminalWorkspacePending(db: Db | DbTransaction, input: { userId: string; botId: string; generation: number }): Promise<void> {
  await db.update(botComputers).set({ workspacePending: true, lastUsedAt: sql`greatest(${botComputers.lastUsedAt}, now())` }).where(and(
    where(input), eq(botComputers.generation, input.generation), inArray(botComputers.state, ["running", "suspending"]),
  ));
}

/** Ends the lifecycle lease and records the result if the caller still holds it. */
export async function releaseBotComputer(
  db: Db,
  input: { userId: string; botId: string; owner: string; fence: number; stopped?: boolean; suspended?: boolean; preserveActivity?: boolean; now?: Date },
): Promise<boolean> {
  const now = input.now ?? new Date();
  const updated = await db
    .update(botComputers)
    .set({
      leaseOwner: null, leaseUntil: null, updatedAt: now,
      ...(input.preserveActivity ? {} : { lastUsedAt: sql`greatest(${botComputers.lastUsedAt}, ${now.toISOString()}::timestamptz)` }),
      ...(input.stopped ? { state: input.suspended ? "suspended" as const : "stopped" as const, providerRef: null, dirty: false, revocationPending: false } : {}),
    })
    .where(and(where(input), held(input)))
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
    if ((await liveSessions(tx, current, now)).length) return { status: "keep" } as const;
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
      await tx.delete(botComputerSessions).where(sessionScope(input));
    } else if (current.revocationPending || current.leaseOwner !== null && current.leaseUntil !== null && current.leaseUntil > now) {
      return "busy";
    } else if ((await liveSessions(tx, current, now)).length) {
      return "busy";
    }
    return takeLifecycleHold(tx, current, { ...input, now });
  });
}

/**
 * The worker sweep claims idle computers, expired claims and dirty computers with no live lease.
 * It skips locked rows and bumps each fence so an old worker cannot write to the claimed row.
 */
export async function claimIdleBotComputers(
  db: Db,
  input: { owner: string; idleBefore: Date; leaseMs: number; limit: number; now?: Date;
    providerKind?: ComputerProviderKind;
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
        or(eq(botComputers.revocationPending, true), sql`not ${liveSessionExists(now)}`),
        // Expired claims can own a partially launched runtime even before a ref was recorded.
        or(isNotNull(botComputers.leaseOwner), eq(botComputers.dirty, true), eq(botComputers.state, "suspending"),
          ...input.exited?.map(({ providerRef, botId, generation }) => and(
            eq(botComputers.providerKind, input.providerKind ?? "docker"), eq(botComputers.providerRef, providerRef),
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
      // Read session rows again after the computer locks have been acquired.
      .where(and(inArray(botComputers.id, due.map((entry) => entry.id)),
        or(eq(botComputers.revocationPending, true), sql`not ${liveSessionExists(now)}`)))
      .returning();
    for (const row of rows) {
      await tx.delete(botComputerSessions).where(and(sessionScope(row), row.revocationPending ? undefined : lte(botComputerSessions.leaseUntil, now)));
    }
    return rows.map((row) => ({ row, owner: input.owner, fence: row.fence }));
  });
}

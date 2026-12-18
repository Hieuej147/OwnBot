import { createHash } from "node:crypto";
import { SandboxInUseError, SandboxRequestError, SandboxUnavailableError, type ActionPermit, type AgentStdioSession, type ComputerRef, type SandboxContext, type SandboxProvider } from "@ownbot/adapter-kit";
import { DEFAULT_EGRESS, SANDBOX_AUTHORITY_MAX_TTL_MS, SANDBOX_IDLE_MS, WORKSPACE_OPERATION_TIMEOUT_MS, WorkspaceMaintenanceResultSchema, type CommandJobStatus, type ComputerMaintenance, type ComputerProviderKind, type ComputerStopReason, type RunLease, type SandboxProfile, type WorkspaceOperation, effectiveEgressPolicy } from "@ownbot/contracts";
import {
  type Db, type ComputerClaim, beginBotComputerStop, bootMaintainedBotComputer, checkpointBotComputerWorkspace, claimBotComputer, claimBotComputerForMaintenance, claimBotComputerForRemoval,
  claimIdleBotComputers, getBotComputer, getAccessibleBot, getBotSandboxEgress, getHostOwnerId, hasSharedCliAccess, insertAuditEvent, markBotComputerWorkspacePending,
  recordBotComputer, releaseBotComputer, renewBotComputerLease, touchRunningBotComputer,
} from "@ownbot/db";
import { logEvent } from "../logging/logger.ts";
import { PROVIDER_SKILLS_MODE, ProviderIdSchema } from "@ownbot/contracts";
import { loadEnabledSkills, type EnabledSkill } from "@ownbot/db";
import { skillsDigest } from "../../../contracts/src/skills.node.ts";
import { computerOwnerKey } from "../../../contracts/src/sandbox-supervisor.node.ts";

export { computerOwnerKey };

/** How long the provider may take to stop a computer, and the lease a removal (stop, reap, egress change) holds. */
const STOP_TIMEOUT_MS = 30_000;
const STOP_LEASE_MS = 60_000;
const BUSY_RETRY_MS = 250;
const AGENT_LEASE_GRACE_MS = 30_000;
const RENEW_RETRY_MS = 5_000;
/** A turn waits for a short call on the same computer, such as the memory review after Clear context (its limit is 120 s). */
export const COMPUTER_WAIT_MS = 130_000;

/** Another operation holds the bot's computer: nothing ran. */
export class SandboxBusyError extends Error {
  constructor() {
    super("the sandbox is busy");
    this.name = "SandboxBusyError";
  }
}

interface ComputerScope { userId: string; botId: string }
type ProvisionScope = ComputerScope & { signal: AbortSignal; ttlMs: number };
type RunScope = ComputerScope & {
  threadId: string; runId: string; signal: AbortSignal; ttlMs: number;
  profile?: SandboxProfile; agentProvider?: string; agentVersion?: string; reuseAgent?: boolean;
  runLease?: RunLease;
  skills?: readonly EnabledSkill[];
  /** How long to wait for another operation to leave the computer. Default: none. */
  waitMs?: number;
};

/** What an operation gets: its computer, the provider and context to call it with, and a way to say it left processes. */
export interface ComputerSession {
  computer: ComputerRef;
  provider: SandboxProvider;
  context: SandboxContext;
  /** Starts renewal for the stdio channel of this claimed CLI run. */
  keepAgentAlive?(stdio: AgentStdioSession): void;
  /** The operation left something running: the computer is removed when it ends. */
  markDirty(): void;
  /** Persist a pending checkpoint before dispatching an operation that can write to the workspace. */
  markWorkspacePending(): Promise<void>;
}

export interface SandboxLifecycle {
  readonly providerKind: ComputerProviderKind;
  /**
   * Runs one governed operation on the bot's computer, with the permit the caller already
   * redeemed: claim (still busy after `waitMs` → SandboxBusyError), provision, persist the ref, prepare, then `operation`.
   * The computer is removed when the operation was aborted (a Stop or a lost lease), failed in the
   * provider, or left processes, and only while this operation still holds the claim: a claim another
   * operation took over stops nothing and marks the row dirty for its holder or the reaper.
   * Every removal is audited first (sandbox.computer_stopped). Otherwise it stays for reuse until idle.
   */
  run<T>(
    scope: RunScope,
    permit: ActionPermit,
    operation: (session: ComputerSession) => Promise<T>,
  ): Promise<T>;
  start(scope: ComputerScope, action: "start" | "wake"): Promise<void>;
  maintain(scope: ComputerScope, operation: ComputerMaintenance): Promise<void>;
  workspaceFiles(scope: ComputerScope, operation: Exclude<WorkspaceOperation, ComputerMaintenance>, signal: AbortSignal): Promise<{ response: Response; generation: number }>;
  commandJob(scope: RunScope, permit: ActionPermit, action: "status" | "cancel", jobId: string): Promise<CommandJobStatus>;
  stop(scope: ComputerScope): Promise<void>;
  heartbeat(scope: ComputerScope): Promise<void>;
  /** Removes computers idle for SANDBOX_IDLE_MS or left by a worker that died; returns how many. */
  reapIdle(signal: AbortSignal): Promise<number>;
  /**
   * Removes the bot's computer now unless an operation holds it (claim → stop → release), e.g. when
   * its owner revoked network access: "busy" leaves it as it is (its next operation replaces the
   * proxy), "none" when there is no computer, "failed" when the provider could not stop it.
   * A Web access change revokes its invalidated generation even if it is launching or busy.
   */
  removeNow(scope: { userId: string; botId: string; revokeGeneration?: number }): Promise<"removed" | "busy" | "none" | "failed">;
  /**
   * The computer generation the bot's next operation expects (for its audit target): the current one
   * while it is booting or running on this provider, else the next (as claimBotComputer starts it).
   */
  expectedGeneration(scope: { userId: string; botId: string }): Promise<number>;
}


/**
 * The lifecycle of bots' computers on the bot_computers row: every operation
 * claims the row (a fence the computer checks, a lease, a new generation from stopped), the ref is
 * stored before any fallible setup, and every removal goes through the same row so an old worker
 * never removes a newer generation. State lives in the database: the idle sweep (worker) finds
 * what to remove after any restart.
 */
export function createSandboxLifecycle(options: {
  db: Db;
  provider: SandboxProvider & { kind: ComputerProviderKind };
  deployment: string;
  computerMode?: "private" | "team";
  /** The operator's network ceiling (SANDBOX_EGRESS_ALLOWED_HOSTS); empty: no bot reaches anything. */
  egressCeiling: ReadonlySet<string>;
  idleMs?: number;
  now?: () => Date;
  canUseAgentProfile?: (actorId: string) => Promise<boolean>;
}): SandboxLifecycle {
  const { db, provider, deployment } = options;
  const idleMs = options.idleMs ?? SANDBOX_IDLE_MS;
  const now = options.now ?? (() => new Date());
  const agentSessions = new Map<string, ComputerSession>();

  /**
   * Removes the claim's computer only while the claim still holds the row: the
   * decision, the audit row and a lease covering the stop are one transaction before the provider
   * is asked. A taken-over claim stops nothing ("lost": the row is marked dirty for its holder or
   * the reaper); "kept" when there was nothing to remove.
   */
  const stopIfHeld = async (
    claim: { userId: string; botId: string; owner: string; fence: number },
    computer: { providerRef: string; generation: number },
    reason: ComputerStopReason | null,
    run?: { threadId: string; runId: string },
    revoke = false,
    ifExited = false,
  ): Promise<"stopped" | "suspended" | "kept" | "lost" | "busy" | "failed"> => {
    try {
      const timestamp = now();
      const decided = await beginBotComputerStop(db, {
        ...claim, generation: computer.generation, reason, run, leaseMs: STOP_LEASE_MS, now: timestamp,
        ...(reason === "idle" ? { idleBefore: new Date(timestamp.getTime() - idleMs) } : {}),
      });
      if (decided.status === "keep") return "kept";
      if (decided.status === "lost") {
        if (reason !== null) logEvent({ event: "sandbox.claim_lost", botId: claim.botId, generation: computer.generation });
        return "lost";
      }
      await provider.stop(
        { botId: claim.botId, providerRef: computer.providerRef, generation: computer.generation },
        {
          ownerKey: computerOwnerKey(deployment, claim.userId, claim.botId), fence: claim.fence,
          ...(revoke ? { revoke: true } : {}),
          ...(ifExited ? { ifExited: true } : {}),
          ...(decided.reason === "idle" || decided.reason === "owner" ? { graceful: true, activity: decided.reason } : {}),
        },
        AbortSignal.timeout(STOP_TIMEOUT_MS),
      );
      return decided.reason === "idle" ? "suspended" : "stopped";
    } catch (error) {
      if (error instanceof SandboxInUseError) {
        return await recordBotComputer(db, { ...claim, state: "running", now: now() }) ? "busy" : "lost";
      }
      logEvent({ event: "sandbox.stop_failed", botId: claim.botId, generation: computer.generation, errorName: error instanceof Error ? error.name : typeof error });
      return "failed";
    }
  };

  function withComputer<T>(scope: RunScope, source: { run: RunScope; permit: ActionPermit }, operation: (session: ComputerSession) => Promise<T>): Promise<T>;
  function withComputer(scope: ProvisionScope, source: { action: "start" | "wake" | ComputerMaintenance["action"]; claim?: ComputerClaim }, operation: (session: ComputerSession) => Promise<void>): Promise<void>;
  async function withComputer<T>(
    scope: ProvisionScope,
    source: { run: RunScope; permit: ActionPermit } | { action: "start" | "wake" | ComputerMaintenance["action"]; claim?: ComputerClaim },
    operation: (session: ComputerSession) => Promise<T>,
  ): Promise<T | undefined> {
    const ttlMs = Math.min(scope.ttlMs, SANDBOX_AUTHORITY_MAX_TTL_MS);
    const run = "run" in source ? source.run : undefined;
    const key = run && `${scope.userId}:${scope.botId}:${run.threadId}:${run.runId}`;
    const agent = run?.reuseAgent && key ? agentSessions.get(key) : undefined;
    if (agent) {
      const signal = AbortSignal.any([scope.signal, agent.context.signal]);
      signal.throwIfAborted();
      const issuedAt = now().getTime();
      const expiresAt = Math.min(issuedAt + ttlMs, agent.context.authority.expiresAt);
      if (expiresAt <= issuedAt) throw new SandboxBusyError();
      const authority = { ...agent.context.authority, operationId: crypto.randomUUID(), issuedAt, expiresAt };
      return operation({ ...agent, context: { ...agent.context, authority, signal } });
    }
    const reserved = "claim" in source ? source.claim : undefined;
    const owner = reserved?.owner ?? crypto.randomUUID();
    const claimComputer = () => claimBotComputer(db, {
      userId: scope.userId, botId: scope.botId, owner, providerKind: provider.kind, leaseMs: ttlMs + AGENT_LEASE_GRACE_MS, now: now(),
      ...("action" in source ? { ownerStart: true } : {}),
      ...(options.computerMode === "team" ? { teamAccess: true } : {}),
    });
    let claim = reserved ?? await claimComputer();
    const waitUntil = performance.now() + (run?.waitMs ?? 0);
    while (claim === "busy" && performance.now() < waitUntil) {
      await new Promise<void>((resolve) => setTimeout(resolve, BUSY_RETRY_MS));
      scope.signal.throwIfAborted();
      claim = await claimComputer();
    }
    if (claim === "busy") throw new SandboxBusyError();
    if (claim === "warm") return;
    if (claim === "not_found") throw new Error("the bot is gone");
    const { row, fence } = claim;
    const issuedAt = now().getTime();
    const runLease = run?.profile === "agent" && run.runLease?.runId === run.runId && run.runLease.threadId === run.threadId ? run.runLease : undefined;
    const sessionStop = new AbortController();
    const context: SandboxContext = {
      userId: scope.userId,
      botId: scope.botId,
      signal: runLease ? AbortSignal.any([scope.signal, sessionStop.signal]) : scope.signal,
      authority: { userId: scope.userId, botId: scope.botId, runId: run?.runId ?? owner, generation: row.generation, fence, operationId: owner, issuedAt, expiresAt: issuedAt + ttlMs },
    };
    const where = { userId: scope.userId, botId: scope.botId, owner, fence };
    let renewalTimer: ReturnType<typeof setTimeout> | undefined;
    let expiryTimer: ReturnType<typeof setTimeout> | undefined;
    let renewalStarted = false;
    const clearRenewal = () => { clearTimeout(renewalTimer); clearTimeout(expiryTimer); };
    const keepAgentAlive = (stdio: AgentStdioSession) => {
      if (!runLease || renewalStarted || context.signal.aborted) return;
      renewalStarted = true;
      const renewAuthority = stdio.renewAuthority?.bind(stdio);
      if (!renewAuthority) {
        logEvent({ event: "sandbox.stdio_renewal_unsupported", botId: scope.botId, runId: runLease.runId, generation: row.generation });
        return;
      }
      const stopSession = () => { sessionStop.abort(); stdio.stop(); };
      const remaining = () => context.authority.expiresAt - now().getTime();
      const schedule = () => {
        clearTimeout(expiryTimer);
        expiryTimer = setTimeout(stopSession, Math.max(0, remaining()));
        renewalTimer = setTimeout(() => { void renew(); }, Math.max(0, remaining() - ttlMs / 2));
      };
      const renew = async () => {
        if (context.signal.aborted || remaining() <= 0) return;
        try {
          const issuedAt = await renewBotComputerLease(db, {
            ...where, generation: row.generation, runLease, leaseMs: ttlMs + AGENT_LEASE_GRACE_MS,
            now, authorityExpiresAt: context.authority.expiresAt, signal: context.signal,
            ...(options.computerMode === "team" ? { teamAccess: true } : {}),
          });
          if (context.signal.aborted || remaining() <= 0) return;
          if (issuedAt === undefined) { stopSession(); return; }
          const authority = { ...context.authority, issuedAt, expiresAt: issuedAt + ttlMs, operationId: crypto.randomUUID() };
          const accepted = await renewAuthority(authority);
          if (context.signal.aborted || remaining() <= 0) return;
          if (!accepted) { stopSession(); return; }
          context.authority = authority;
          schedule();
        } catch {
          if (context.signal.aborted || remaining() <= 0) return;
          renewalTimer = setTimeout(() => { void renew(); }, Math.min(RENEW_RETRY_MS, Math.max(1, ttlMs / 4), remaining()));
        }
      };
      context.signal.addEventListener("abort", clearRenewal, { once: true });
      schedule();
    };
    let computer: ComputerRef | undefined;
    let dirty = false;
    let failed = true;
    let firewallRequired = false;
    let provisioning = false;
    try {
      // The network policy is read for every operation: a saved change (new revision) replaces the
      // bot's proxy at its next ensure, and the old proxy's tunnels die with it.
      const bot = await getAccessibleBot(db, scope);
      if (!bot || ("action" in source && bot.archivedAt !== null)) throw new Error("the bot is gone");
      const egress = effectiveEgressPolicy((await getBotSandboxEgress(db, { userId: bot.userId, botId: bot.id })) ?? DEFAULT_EGRESS, options.egressCeiling);
      const hostOwner = options.computerMode === "team" ? await getHostOwnerId(db) : undefined;
      const allowAgent = async () => await options.canUseAgentProfile?.(scope.userId) ||
        (options.computerMode === "team" && await hasSharedCliAccess(db, scope));
      const ownerProvider = "action" in source && bot.runtimeKind === "cli" && bot.provider && await allowAgent() ? bot.provider : undefined;
      const agentProvider = run?.agentProvider ?? ownerProvider;
      const profile = ownerProvider ? "agent" : run?.profile;
      const teamOwner = hostOwner ?? bot.userId;
      const teamKey = options.computerMode === "team" && !bot.memberEdited && (hostOwner || bot.userId === scope.userId)
        ? createHash("sha256").update(`ownbot.team-computer.v1|${deployment}|${teamOwner}`).digest("hex")
        : undefined;
      const providerId = ProviderIdSchema.safeParse(agentProvider);
      const skillMode = providerId.success ? PROVIDER_SKILLS_MODE[providerId.data] : undefined;
      const pinned = skillMode && skillMode !== "instructions" ? run?.skills ?? await loadEnabledSkills(db, scope) : undefined;
      const permit = "permit" in source ? source.permit : { ownerAuditId: (await insertAuditEvent(db, {
        userId: scope.userId, botId: scope.botId, initiatorKind: "person", eventType: "sandbox.computer_started",
        action: `sandbox.computer_${source.action}`, intent: "write", decision: "allow", decisionSource: "user_request",
        carriedOut: true, target: { computerGeneration: String(row.generation) },
      })).id };
      provisioning = true;
      computer = await provider.provision({
        botId: scope.botId, ownerKey: computerOwnerKey(deployment, scope.userId, scope.botId), generation: row.generation, fence,
        ...(bot.userId !== scope.userId ? { sharedWorkspace: true } : {}),
        ...(teamKey ? { teamKey, teamShared: true } : {}),
        egress: bot.webAccess && !bot.memberPrivate && !bot.memberEdited && bot.userId === scope.userId ? { ...egress, mode: "open" } : egress,
        ...(profile ? { profile } : {}), ...(agentProvider ? { agentProvider } : {}),
        ...(run?.agentVersion ? { agentVersion: run.agentVersion } : {}),
        ...(pinned ? { skills: {
          digest: skillsDigest(pinned),
          skills: pinned.map(({ slug, revisionId, contentDigest, content, files }) => ({ slug, revisionId, contentDigest, content, files })),
        } } : {}),
      }, permit, context);
      // The ref is stored before anything else can fail: a crash after this still knows what to remove.
      if (!(await recordBotComputer(db, { ...where, state: "running", providerRef: computer.providerRef, now: now() }))) throw new Error("the computer claim was lost");
      if (computer.fresh) logEvent({ event: "sandbox.computer_started", botId: scope.botId, generation: row.generation });
      await provider.prepare(computer, permit, context);
      let workspacePending = row.workspacePending;
      const workspaceClaim = () => ({ ...where, generation: row.generation, now: now() });
      const session: ComputerSession = {
        computer, provider, context,
        ...(runLease ? { keepAgentAlive } : {}),
        markDirty: () => void (dirty = true),
        async markWorkspacePending() {
          if (!await markBotComputerWorkspacePending(db, workspaceClaim())) throw new Error("the computer claim was lost");
          workspacePending = true;
        },
      };
      if (key && run?.profile === "agent") agentSessions.set(key, session);
      let result;
      try {
        result = await operation(session);
      } finally {
        clearRenewal();
        context.signal.removeEventListener("abort", clearRenewal);
        sessionStop.abort();
        if (key && agentSessions.get(key) === session) agentSessions.delete(key);
        // A failed metadata write leaves pending set for the next operation or idle stop.
        if (workspacePending) {
          await checkpointBotComputerWorkspace(db, workspaceClaim()).catch(() => {
            logEvent({ event: "sandbox.workspace_checkpoint_failed", botId: scope.botId, generation: row.generation });
          });
        }
      }
      failed = false;
      return result;
    } catch (error) {
      if (computer && error instanceof SandboxRequestError && error.code === "busy") failed = false;
      firewallRequired = !computer && error instanceof SandboxUnavailableError && error.reason === "egress_firewall_required";
      if (!computer && (error instanceof SandboxInUseError || (error instanceof SandboxUnavailableError && error.reason === "provider_private_only"))) {
        provisioning = false;
        if (error instanceof SandboxInUseError) {
          if (row.state === "running") failed = false;
          throw new SandboxBusyError();
        }
      }
      throw error;
    } finally {
      const reason: ComputerStopReason | null = dirty ? "dirty" : scope.signal.aborted ? "aborted" : failed ? "failed" : null;
      let stopped = false;
      // The common case, nothing to remove and the row clean: released in one statement. Otherwise
      // (a reason, a dirty row, or a lost claim) the stop is decided in a transaction holding the row.
      const releasedClean = computer !== undefined && reason === null && (await releaseBotComputer(db, { ...where, onlyClean: true, now: now() }).catch(() => false));
      if (!releasedClean) {
        if (computer) {
          const outcome = await stopIfHeld(where, computer, reason, run);
          stopped = outcome === "stopped";
          if (outcome === "failed") await recordBotComputer(db, { ...where, state: "error", now: now() }).catch(() => false);
        } else if (reason !== null) {
          // An owner boot can lose the supervisor reply after the runtime was created.
          const cleanup = provisioning && !firewallRequired;
          await recordBotComputer(db, { ...where, state: "error", firewallRequired, ...(cleanup ? { dirty: true } : {}), now: now() }).catch(() => false);
        }
        await releaseBotComputer(db, { ...where, stopped, now: now() }).catch(() => false);
      }
    }
  }

  return {
    providerKind: provider.kind,

    async run(scope, permit, operation) {
      return withComputer(scope, { run: scope, permit }, operation);
    },

    async start(scope, action) {
      const ttlMs = 90_000;
      await withComputer({ ...scope, ttlMs, signal: AbortSignal.timeout(ttlMs) }, { action }, async () => {});
    },

    async maintain(scope, operation) {
      if (!provider.workspaceOperation) throw new SandboxUnavailableError();
      const owner = crypto.randomUUID();
      const claim = await claimBotComputerForMaintenance(db, { ...scope, owner, leaseMs: WORKSPACE_OPERATION_TIMEOUT_MS + 30_000, now: now() });
      if (claim === "busy") throw new SandboxBusyError();
      if (claim === "not_found") throw new SandboxRequestError("not_found");
      const { generation } = claim.row;
      const held = { ...scope, owner, fence: claim.fence };
      const ttlMs = 90_000;
      let reserved: ComputerClaim | undefined;
      try {
        await insertAuditEvent(db, {
          ...scope, initiatorKind: "person", eventType: "sandbox.computer_stopped", action: `sandbox.computer_${operation.action}`,
          intent: "write", decision: "allow", decisionSource: "user_request", carriedOut: true,
          target: { computerGeneration: String(generation), ...("revision" in operation && operation.revision ? { revisionId: operation.revision } : {}) },
        });
        const response = await provider.workspaceOperation(scope.botId, {
          operation, ownerKey: computerOwnerKey(deployment, scope.userId, scope.botId), generation, fence: claim.fence,
        }, AbortSignal.timeout(WORKSPACE_OPERATION_TIMEOUT_MS));
        if (!WorkspaceMaintenanceResultSchema.safeParse(await response.json().catch(() => null)).success) throw new SandboxUnavailableError();
        reserved = await bootMaintainedBotComputer(db, { ...held, generation, now: now(), leaseMs: ttlMs + 30_000 });
        if (!reserved) throw new SandboxBusyError();
      } catch (error) {
        const unmodified = error instanceof SandboxInUseError ||
          error instanceof SandboxRequestError && (error.code === "not_found" || error.code === "too_large") ||
          error instanceof SandboxUnavailableError && error.reason === "backup_failed";
        await recordBotComputer(db, { ...held, state: unmodified ? claim.row.state : "error", firewallRequired: unmodified && claim.row.firewallRequired, now: now() });
        await releaseBotComputer(db, { ...held, preserveActivity: true, now: now() });
        if (error instanceof SandboxInUseError) throw new SandboxBusyError();
        throw error;
      }
      await withComputer({ ...scope, ttlMs, signal: AbortSignal.timeout(ttlMs) }, { action: operation.action, claim: reserved }, async () => {});
    },

    async workspaceFiles(scope, operation, signal) {
      const bot = await getAccessibleBot(db, scope);
      if (!bot || bot.archivedAt !== null) throw new SandboxRequestError("not_found");
      if (!provider.workspaceOperation) throw new SandboxUnavailableError();
      const row = await getBotComputer(db, scope);
      if (!row || row.providerKind !== provider.kind) {
        if (operation.action === "revisions") return { response: Response.json([]), generation: 0 };
        throw new SandboxRequestError("not_found");
      }
      if (operation.action !== "revisions" && !["suspended", "stopped", "error"].includes(row.state)) throw new SandboxBusyError();
      const response = await provider.workspaceOperation(scope.botId, {
        operation, ownerKey: computerOwnerKey(deployment, scope.userId, scope.botId), generation: row.generation, fence: row.fence,
        ...(bot.userId !== scope.userId ? { sharedWorkspace: true } : {}),
      }, signal);
      return { response, generation: row.generation };
    },

    async commandJob(scope, permit, action, jobId) {
      if (!provider.commandJob) throw new SandboxUnavailableError();
      const generation = Number(jobId.split(".")[0]);
      const owner = crypto.randomUUID();
      const claim = await claimBotComputer(db, {
        ...scope, owner, providerKind: provider.kind, jobGeneration: generation, leaseMs: scope.ttlMs + 30_000, now: now(),
        ...(options.computerMode === "team" ? { teamAccess: true } : {}),
      });
      if (claim === "busy") throw new SandboxBusyError();
      if (claim === "not_found" || claim === "warm") throw new SandboxRequestError("not_found");
      const { fence } = claim;
      const issuedAt = now().getTime();
      const { userId, botId, runId } = scope;
      try {
        return await provider.commandJob(botId, {
          ownerKey: computerOwnerKey(deployment, userId, botId), generation, fence, action, jobId,
          authority: { userId, botId, runId, generation, fence, operationId: owner, issuedAt, expiresAt: issuedAt + scope.ttlMs },
        }, permit, scope.signal);
      } finally {
        await releaseBotComputer(db, { userId, botId, owner, fence, preserveActivity: action === "status", now: now() });
      }
    },

    async heartbeat(scope) {
      await touchRunningBotComputer(db, { ...scope, now: now() });
    },

    async stop(scope) {
      const owner = crypto.randomUUID();
      const claim = await claimBotComputerForRemoval(db, { ...scope, owner, leaseMs: STOP_LEASE_MS, now: now() });
      if (claim === "none") return;
      if (claim === "busy") throw new SandboxBusyError();
      const held = { ...scope, owner, fence: claim.fence };
      const outcome = await stopIfHeld(held, { providerRef: claim.row.providerRef ?? "", generation: claim.row.generation }, "owner");
      if (outcome === "failed") await recordBotComputer(db, { ...held, state: "error", dirty: true, now: now() });
      await releaseBotComputer(db, { ...held, stopped: outcome === "stopped", now: now() });
      if (outcome === "busy" || outcome === "lost") throw new SandboxBusyError();
      if (outcome === "failed") throw new SandboxUnavailableError();
    },

    async reapIdle(signal) {
      if (signal.aborted) return 0;
      const owner = crypto.randomUUID();
      const exited = await provider.exitedComputers?.(signal).catch(() => {
        if (!signal.aborted) logEvent({ event: "sandbox.inventory_unavailable" });
        return [];
      }) ?? [];
      if (signal.aborted) return 0;
      const claims = await claimIdleBotComputers(db, { owner, idleBefore: new Date(now().getTime() - idleMs), leaseMs: STOP_LEASE_MS, limit: 50, now: now(), exited });
      let removed = 0;
      for (const { row, fence } of claims) {
        const claim = { userId: row.userId, botId: row.botId, owner, fence };
        if (signal.aborted) {
          await releaseBotComputer(db, { ...claim, preserveActivity: true, now: now() });
          continue;
        }
        // A row that never got a ref has no computer to remove.
        const crashed = !row.dirty && exited.some((entry) => entry.providerRef === row.providerRef && entry.botId === row.botId && entry.generation === row.generation);
        const outcome = row.providerRef === null && !row.dirty && row.state !== "suspending" ? "stopped"
          : await stopIfHeld(claim, { providerRef: row.providerRef ?? "", generation: row.generation }, row.dirty ? "dirty" : crashed ? "failed" : "idle", undefined, row.dirty, crashed);
        const stopped = outcome === "stopped" || outcome === "suspended";
        if (stopped) removed += 1;
        if (outcome === "failed") await recordBotComputer(db, { ...claim, state: "error", now: now() }).catch(() => false);
        await releaseBotComputer(db, { ...claim, stopped, suspended: outcome === "suspended", preserveActivity: true, now: now() }).catch(() => false);
        if (stopped) logEvent({ event: "sandbox.computer_reaped", botId: row.botId, generation: row.generation });
      }
      return removed;
    },

    async removeNow(scope) {
      const owner = crypto.randomUUID();
      const claim = await claimBotComputerForRemoval(db, { ...scope, owner, leaseMs: STOP_LEASE_MS, now: now() });
      if (claim === "busy" || claim === "none") return claim;
      const { row, fence } = claim;
      const held = { ...scope, owner, fence };
      const revoked = scope.revokeGeneration !== undefined;
      const outcome = row.providerRef === null && !revoked ? "stopped"
        : await stopIfHeld(held, { providerRef: row.providerRef ?? "", generation: row.generation }, "egress_changed", undefined, revoked);
      const stopped = outcome === "stopped";
      if (outcome === "failed") await recordBotComputer(db, { ...held, state: "error", now: now() }).catch(() => false);
      await releaseBotComputer(db, { ...held, stopped, now: now() }).catch(() => false);
      // A claim taken over in between is another operation's computer now: busy, not a failure.
      return stopped ? "removed" : outcome === "lost" ? "busy" : "failed";
    },

    async expectedGeneration(scope) {
      const row = await getBotComputer(db, scope);
      if (!row) return 1;
      const fresh = row.state === "stopped" || row.state === "suspended" || row.state === "suspending" || row.state === "error" ||
        row.dirty || row.providerKind !== provider.kind;
      return fresh ? row.generation + 1 : row.generation;
    },
  };
}

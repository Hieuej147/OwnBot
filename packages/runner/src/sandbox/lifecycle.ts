import type { PersonalProviderHome } from "@ownbot/contracts";
import { createHash } from "node:crypto";
import { OwnerGatewayProviderSchema } from "@ownbot/contracts";
import { modelGatewayEnabled } from "../executor/model-gateway.ts";
import { SandboxInUseError, SandboxRequestError, SandboxUnavailableError, type ActionPermit, type AgentStdioSession, type ComputerRef, type SandboxContext, type SandboxProvider } from "@ownbot/adapter-kit";
import { DEFAULT_EGRESS, SANDBOX_AUTHORITY_MAX_TTL_MS, SANDBOX_IDLE_MS, WORKSPACE_OPERATION_TIMEOUT_MS, WorkspaceMaintenanceResultSchema, type CommandJobStatus, type ComputerMaintenance, type ComputerProviderKind, type ComputerStopReason, type RunLease, type SandboxProfile, type WorkspaceOperation, effectiveEgressPolicy } from "@ownbot/contracts";
import {
  claimHostProviderAccountWriter, claimProviderAccountWriter, personalProviderHome, releaseProviderAccountWriter, renewProviderAccountWriter, type ProviderAccountScope, type Db, type ComputerClaim, admitBotComputerSession, bootMaintainedBotComputer, claimBotComputer, claimBotComputerForMaintenance, claimBotComputerForRemoval,
  claimIdleBotComputers, finishComputerResource, getBotComputer, getAccessibleBot, getBotSandboxEgress, getMemberWebAccess, getHostOwnerId, hasSharedCliAccess, holdResourceInComputerSession, insertAuditEvent, markSessionWorkspacePending,
  recordBotComputer, releaseBotComputer, renewBotComputerMaintenance, renewBotComputerSession, startBootedBotComputerSession, touchRunningBotComputer,
  type ComputerResourceClaim, type ComputerSessionClaim,
} from "@ownbot/db";
import { logEvent } from "../logging/logger.ts";
import { createAgentRenewal } from "./agent-renewal.ts";
import { PROVIDER_SKILLS_MODE, ProviderIdSchema } from "@ownbot/contracts";
import { loadEnabledSkills, type EnabledSkill } from "@ownbot/db";
import { skillsDigest } from "../../../contracts/src/skills.node.ts";
import { computerOwnerKey } from "../../../contracts/src/sandbox-supervisor.node.ts";

export { computerOwnerKey };

import { COMPUTER_RESOURCE_POLICY, COMPUTER_SESSION_POLICY, computerResourceWaitMs, redactCliOutput, untrustedJson, type ComputerResource, type ComputerResourceLane, type ComputerSessionLane } from "@ownbot/contracts";
import { acquireComputerSession, computerAuthority, computerWaitMs, ComputerLaunchBusy, SandboxBusyError, waitForComputerAdmission, waitForComputerResource } from "./session-admission.ts";
import { createLifecycleStop, STOP_LEASE_MS } from "./lifecycle-hold.ts";
import { finishComputerSession } from "./session-end.ts";

export { SandboxBusyError } from "./session-admission.ts";

const AGENT_LEASE_GRACE_MS = 30_000;
class ComputerProvisionBusy extends SandboxBusyError {}
/** A computer admitted this session but did not answer before anything ran in it. */
class ComputerJoinError extends Error {}

interface ComputerScope { userId: string; botId: string }
type ProvisionScope = ComputerScope & { signal: AbortSignal; ttlMs: number };
type RunScope<T = never> = ComputerScope & {
  threadId: string; runId: string; signal: AbortSignal; ttlMs: number;
  profile?: SandboxProfile; agentProvider?: string; agentVersion?: string; reuseAgent?: boolean; renewFileTransfer?: boolean;
  hostShared?: boolean;
  ownSignIn?: number;
  hostAccount?: boolean;
  personalProviderHome?: PersonalProviderHome;
  accountWriter?: { scope: ProviderAccountScope; id: string };
  modelGateway?: boolean;
  runLease?: RunLease;
  skills?: readonly EnabledSkill[];
  /** Optional deadline override for a caller with a shorter or longer operation budget. */
  waitMs?: number;
  lane?: ComputerSessionLane;
  onProvisioned?: (ensureMs: number, fresh: boolean) => void;
  onAdmissionWait?: (waiting: boolean) => void;
  resource?: {
    name: ComputerResource;
    lane: ComputerResourceLane;
    pauseIdle?: () => () => void;
    inUse(message: string): T;
  };
};
type RunSource<T> = { run: RunScope<T>; permit: ActionPermit; replace?: boolean; resourceDeadline: number };

function resourceInUse(resource: ComputerResource, title: string | null): string {
  const conversation = title ? `the conversation with title ${untrustedJson(redactCliOutput(title))}` : "another conversation";
  return `This resource is in use by ${conversation}. ${COMPUTER_RESOURCE_POLICY[resource].inUseAdvice} Tell the person if you cannot continue.`;
}

/** What an operation gets: its computer, the provider and context to call it with, and a way to say it left processes. */
export interface ComputerSession {
  computer: ComputerRef;
  provider: SandboxProvider;
  context: SandboxContext;
  personalProviderHome?: PersonalProviderHome;
  resource?: {
    changed: boolean;
    needsRefresh(view: string): boolean;
    confirm(view: string): void;
  };
  /** Starts renewal for the stdio channel of this claimed CLI run. */
  keepAgentAlive?(stdio: AgentStdioSession): void;
  /** The operation left something running. The final session will retire the computer. */
  markDirty(): void;
  /**
   * The operation ended without a report from the computer (a Stop or a lost connection). The computer
   * cleans up by itself, so others keep working; it is replaced only when nobody uses it.
   */
  markUnconfirmed(): void;
  /** Persist a pending checkpoint before dispatching an operation that can write to the workspace. */
  markWorkspacePending(): Promise<void>;
}

export interface SandboxLifecycle {
  readonly providerKind: ComputerProviderKind;
  /**
   * Run a governed operation under a shared session. A cold start holds the lifecycle lease
   * until it can transfer that hold to the session. A dirty session leaves retirement to the
   * last session or to the reaper, which audits removal before dispatching it.
   */
  run<T>(
    scope: RunScope<T>,
    permit: ActionPermit,
    operation: (session: ComputerSession) => Promise<T>,
  ): Promise<T>;
  verifyNativePath(scope: Pick<RunScope, "userId" | "botId" | "threadId" | "runId">, path: string, allowMissing: boolean, signal: AbortSignal): Promise<void>;
  start(scope: ComputerScope, action: "start" | "wake"): Promise<void>;
  maintain(scope: ComputerScope, operation: ComputerMaintenance): Promise<void>;
  workspaceFiles(scope: ComputerScope, operation: Exclude<WorkspaceOperation, ComputerMaintenance>, signal: AbortSignal): Promise<{ response: Response; generation: number }>;
  commandJob(scope: RunScope, permit: ActionPermit, action: "status" | "cancel", jobId: string): Promise<CommandJobStatus>;
  stop(scope: ComputerScope): Promise<void>;
  heartbeat(scope: ComputerScope): Promise<void>;
  /** Removes computers idle for the configured window or left by a worker that died; returns how many. */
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
 * Lifecycle changes use the computer row. Operations use sessions scoped to that row's
 * generation and fence. Record a new runtime before preparing it so the reaper can recover it.
 */
export function createSandboxLifecycle(options: {
  db: Db;
  provider: SandboxProvider & { kind: ComputerProviderKind };
  deployment: string;
  computerMode?: "private" | "team";
  /** The operator's network ceiling (SANDBOX_EGRESS_ALLOWED_HOSTS); empty: no bot reaches anything. */
  egressCeiling: ReadonlySet<string>;
  idleMs?: number;
  cliLimit?: number;
  now?: () => Date;
  canUseAgentProfile?: (actorId: string) => Promise<boolean>;
}): SandboxLifecycle {
  const { db, provider, deployment } = options;
  const idleMs = options.idleMs ?? SANDBOX_IDLE_MS;
  const now = options.now ?? (() => new Date());
  const agentSessions = new Map<string, { session: ComputerSession; claim: ComputerSessionClaim }>();

  const stopIfHeld = createLifecycleStop(db, provider, deployment, idleMs, now);
  const cliLimit = options.cliLimit ?? 3;
  const access = options.computerMode === "team" ? { teamAccess: true as const } : {};

  async function settleResource(claim: ComputerResourceClaim) {
    try {
      await finishComputerResource(db, claim, now());
    } catch (error) {
      logEvent({ event: "sandbox.resource_finish_failed", botId: claim.botId, generation: claim.generation,
        errorName: error instanceof Error ? error.name : typeof error });
    }
  }

  function withResource(session: ComputerSession, claim?: ComputerResourceClaim): ComputerSession {
    if (!claim) return session;
    return { ...session, resource: {
      changed: claim.changed,
      needsRefresh: (view) => claim.confirmedViews !== null && !claim.confirmedViews.includes(view),
      confirm(view) {
        if (claim.confirmedViews && !claim.confirmedViews.includes(view)) claim.confirmedViews.push(view);
      },
    } };
  }

  function withComputer<T>(scope: RunScope<T>, source: RunSource<T>, operation: (session: ComputerSession) => Promise<T>): Promise<T>;
  function withComputer(scope: ProvisionScope, source: { action: "start" | "wake" | ComputerMaintenance["action"]; claim?: ComputerClaim }, operation: (session: ComputerSession) => Promise<void>): Promise<void>;
  async function withComputer<T>(
    scope: ProvisionScope,
    source: RunSource<T> | { action: "start" | "wake" | ComputerMaintenance["action"]; claim?: ComputerClaim },
    operation: (session: ComputerSession) => Promise<T>,
  ): Promise<T | undefined> {
    const ttlMs = Math.min(scope.ttlMs, SANDBOX_AUTHORITY_MAX_TTL_MS);
    const run = "run" in source ? source.run : undefined;
    const key = run && `${scope.userId}:${scope.botId}:${run.threadId}:${run.runId}`;
    const activeAgent = run?.reuseAgent && key ? agentSessions.get(key) : undefined;
    const reserved = "claim" in source ? source.claim : undefined;
    const id = reserved?.owner ?? crypto.randomUUID();
    const resourceOptions = run?.resource;
    const resource = resourceOptions && run && {
      name: resourceOptions.name, threadId: run.threadId, runId: run.runId, operationId: id,
      leaseMs: ttlMs + AGENT_LEASE_GRACE_MS, now, signal: scope.signal,
    };
    const resourceDeadline = "run" in source ? source.resourceDeadline : 0;
    if (activeAgent && !activeAgent.session.context.authority.sessionId) {
      const agent = activeAgent.session;
      const signal = AbortSignal.any([scope.signal, agent.context.signal]);
      signal.throwIfAborted();
      const claim = resource && await waitForComputerResource(
        () => holdResourceInComputerSession(db, { ...scope, ...access }, activeAgent.claim, { ...resource, signal }),
        signal, resourceDeadline, resourceOptions?.pauseIdle,
      );
      if (claim === "busy") throw new SandboxBusyError();
      if (claim === "not_found") throw new Error("the computer session was lost");
      if (claim && "kind" in claim) return resourceOptions!.inUse(resourceInUse(resourceOptions!.name, claim.title));
      try {
        const issuedAt = now().getTime();
        const expiresAt = Math.min(issuedAt + ttlMs, agent.context.authority.expiresAt);
        if (expiresAt <= issuedAt) throw new SandboxBusyError();
        const authority = { ...agent.context.authority, operationId: id, issuedAt, expiresAt };
        return await operation(withResource({ ...agent, context: { ...agent.context, authority, signal } }, claim));
      } finally {
        if (claim) await settleResource(claim);
      }
    }
    const admission = { ...scope, ...access, id, runId: run?.runId, lane: run?.lane ?? "operation" as const,
      providerKind: provider.kind, cliLimit, leaseMs: ttlMs + AGENT_LEASE_GRACE_MS,
      replace: "replace" in source && source.replace };
    const admit = () => acquireComputerSession(admission, (input) => admitBotComputerSession(db, input, resource),
      now, run?.waitMs, run?.onAdmissionWait);
    const admitted = run
      ? resource ? await waitForComputerResource(admit, scope.signal, resourceDeadline, resourceOptions?.pauseIdle) : await admit()
      : reserved ?? await claimBotComputer(db, { ...admission, owner: id, ownerStart: true, now: now() });
    if (admitted === "busy") throw new SandboxBusyError();
    if (admitted === "warm") return;
    if (admitted === "not_found") throw new Error("the bot is gone");
    if ("kind" in admitted && admitted.kind === "in_use") return resourceOptions!.inUse(resourceInUse(resourceOptions!.name, admitted.title));
    const resourceClaim = "kind" in admitted ? admitted.resource : undefined;
    const boot = "kind" in admitted ? admitted.kind === "boot" ? admitted.claim : undefined : admitted;
    let shared = "kind" in admitted && admitted.kind === "session" ? admitted.session : undefined;
    const row = (boot?.row ?? shared?.row)!;
    const fence = row.fence;
    const where = { userId: scope.userId, botId: scope.botId, owner: id, fence };
    const runLease = run?.runLease?.runId === run?.runId && run?.runLease?.threadId === run?.threadId ? run?.runLease : undefined;
    const sessionStop = new AbortController();
    const context: SandboxContext = {
      userId: scope.userId, botId: scope.botId,
      // Only a renewed CLI session ends with its hold; callers may finish using an operation result afterwards.
      signal: runLease ? AbortSignal.any([scope.signal, sessionStop.signal]) : scope.signal,
      authority: computerAuthority(scope, row, id, ttlMs, now(), run?.runId, shared?.row.sessionCapacity != null),
    };
    const renewAccount = async (authorityExpiry: number) => {
      const writer = run?.accountWriter;
      return !writer || renewProviderAccountWriter(db, writer.scope, writer.id, new Date(authorityExpiry + AGENT_LEASE_GRACE_MS), now());
    };
    const renewal = runLease && createAgentRenewal({
      context, ttlMs, now, stop: () => sessionStop.abort(),
      async renewLease() {
        const issuedAt = shared ? await renewBotComputerSession(db, shared, {
          ...scope, ...access, runLease, leaseMs: ttlMs + AGENT_LEASE_GRACE_MS,
          now, authorityExpiresAt: context.authority.expiresAt, signal: context.signal,
        }) : undefined;
        return issuedAt !== undefined && await renewAccount(issuedAt + ttlMs) ? issuedAt : undefined;
      },
      onUnsupported: () => logEvent({ event: "sandbox.stdio_renewal_unsupported", botId: scope.botId, runId: runLease.runId, generation: row.generation }),
    });
    if (run?.renewFileTransfer && renewal) context.keepFileTransferAlive = (renewAuthority, stop) => {
      renewal.keepAlive({ renewAuthority, stop });
    };
    let computer: ComputerRef | undefined;
    let dirty = false;
    let failed = true;
    let firewallRequired = false;
    let provisioning = false;
    let prepared = false;
    let unconfirmed = false;
    try {
      // The network policy is read for every operation: a saved change (new revision) replaces the
      // bot's proxy at its next ensure, and the old proxy's tunnels die with it.
      const bot = await getAccessibleBot(db, scope);
      if (!bot || ("action" in source && bot.archivedAt !== null)) throw new Error("the bot is gone");
      const personalHome = run?.personalProviderHome;
      if (personalHome && (!bot.memberPrivate || bot.userId !== scope.userId || bot.provider !== run?.agentProvider || run.modelGateway)) {
        throw new Error("the bot provider is unavailable");
      }
      if (bot.memberPrivate && run?.agentProvider && !personalHome && !run.modelGateway) throw new Error("the bot provider is unavailable");
      const egress = effectiveEgressPolicy((await getBotSandboxEgress(db, { userId: bot.userId, botId: bot.id })) ?? DEFAULT_EGRESS, options.egressCeiling);
      const ownsBot = bot.userId === scope.userId;
      if (ownsBot && bot.memberPrivate) egress.memberUserId = scope.userId;
      if (ownsBot && bot.webAccess &&
          (bot.memberPrivate ? await getMemberWebAccess(db, scope.userId) : !bot.memberEdited)) egress.mode = "open";
      const hostOwner = options.computerMode === "team" ? await getHostOwnerId(db) : undefined;
      const startingCli = "action" in source && bot.runtimeKind === "cli" && bot.provider;
      const ownerAgent = startingCli && !bot.memberPrivate && !bot.memberEdited && await options.canUseAgentProfile?.(scope.userId);
      const sharedAgent = run?.hostShared || (startingCli && !ownerAgent);
      const allowSharedAgent = !modelGatewayEnabled() && sharedAgent && hostOwner && await hasSharedCliAccess(db, scope);
      if (run?.hostShared && (!allowSharedAgent || bot.provider !== run.agentProvider)) throw new Error("the bot provider is unavailable");
      const ownerProvider = startingCli && (ownerAgent || allowSharedAgent) ? bot.provider : undefined;
      const agentProvider = run?.agentProvider ?? ownerProvider;
      // A member's own sign-in never goes through the gateway; owner and granted runs do, so the gateway is the only refresher.
      const gatewayAgent = !personalHome && (run?.modelGateway || (modelGatewayEnabled() && OwnerGatewayProviderSchema.safeParse(agentProvider).success));
      // An OwnBot operation can use the jailed shell in the existing agent computer.
      const profile = ownerProvider ? "agent" : shared && run?.profile === "tool" ? undefined : run?.profile;
      const teamOwner = hostOwner ?? bot.userId;
      const teamStorage = options.computerMode === "team" && !bot.memberEdited && !bot.memberPrivate && teamOwner === scope.userId;
      const teamKey = teamStorage || (!gatewayAgent && allowSharedAgent && agentProvider)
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
      const ensureStart = performance.now();
      computer = await provider.provision({
        botId: scope.botId, ownerKey: computerOwnerKey(deployment, scope.userId, scope.botId), generation: row.generation, fence,
        ...(bot.memberPrivate ? { memberComputer: true } : {}),
        ...(bot.userId !== scope.userId ? { sharedWorkspace: true } : {}),
        ...(teamKey ? { teamKey, ...(teamStorage ? { teamShared: true } : {}) } : {}),
        ...(gatewayAgent ? { modelGateway: true } : {}),
        egress,
        ...(profile ? { profile } : {}), ...(agentProvider ? { agentProvider } : {}),
        ...(personalHome ? { personalProviderHome: personalHome } : {}),
        ...(run?.agentVersion ? { agentVersion: run.agentVersion } : {}),
        ...(shared ? { join: true } : {}),
        ...(pinned ? { skills: {
          digest: skillsDigest(pinned),
          skills: pinned.map(({ slug, revisionId, contentDigest, content, files }) => ({ slug, revisionId, contentDigest, content, files })),
        } } : {}),
      }, permit, context);
      run?.onProvisioned?.(Math.round(performance.now() - ensureStart), computer.fresh);
      // The ref is stored before anything else can fail: a crash after this still knows what to remove.
      if (boot && !(await recordBotComputer(db, { ...where, state: "running", providerRef: computer.providerRef,
        sessionCapacity: computer.sessionCapacity ?? null, now: now() }))) throw new Error("the computer claim was lost");
      if (computer.fresh) logEvent({ event: "sandbox.computer_started", botId: scope.botId, generation: row.generation });
      await provider.prepare(computer, permit, context);
      prepared = true;
      if (boot && run) {
        shared = await startBootedBotComputerSession(db, {
          ...admission, claim: boot, sessionCapacity: computer.sessionCapacity, now: now(),
        });
        if (!shared) throw new Error("the computer claim was lost");
        context.authority = computerAuthority(scope, row, id, ttlMs, now(), run.runId, shared.row.sessionCapacity !== null);
      }
      if (!await renewAccount(context.authority.expiresAt)) throw new SandboxBusyError();
      const session: ComputerSession = {
        computer, provider, context,
        ...(personalHome ? { personalProviderHome: personalHome } : {}),
        ...(renewal ? { keepAgentAlive: renewal.keepAlive } : {}),
        markDirty: () => void (dirty = true),
        markUnconfirmed: () => void (unconfirmed = true),
        async markWorkspacePending() {
          if (!shared || !await markSessionWorkspacePending(db, shared, { ...scope, ...access, now: now() })) {
            throw new Error("the computer session was lost");
          }
        },
      };
      if (key && shared && COMPUTER_SESSION_POLICY[admission.lane].capacity === "cli") agentSessions.set(key, { session, claim: shared });
      try {
        const result = await operation(withResource(session, resourceClaim));
        failed = false;
        return result;
      } finally {
        if (key && agentSessions.get(key)?.session === session) agentSessions.delete(key);
      }
    } catch (error) {
      if (computer && error instanceof SandboxRequestError && error.code === "busy") {
        failed = false;
        throw new SandboxBusyError();
      }
      firewallRequired = !computer && error instanceof SandboxUnavailableError && error.reason === "egress_firewall_required";
      if (!computer && (error instanceof SandboxInUseError || (error instanceof SandboxUnavailableError && error.reason === "provider_private_only"))) {
        provisioning = false;
        if (error instanceof SandboxInUseError) {
          if (run) {
            if (boot && row.state === "running") failed = false;
            throw new ComputerProvisionBusy();
          }
          if (row.state === "running") failed = false;
          throw new SandboxBusyError();
        }
      }
      const unreachable = !prepared && !scope.signal.aborted;
      unconfirmed ||= unreachable;
      if (shared && unreachable && error instanceof SandboxUnavailableError) throw new ComputerJoinError(undefined, { cause: error });
      throw error;
    } finally {
      renewal?.close();
      sessionStop.abort();
      // Ending a request also cancels it on the computer, so a failure or Stop must not keep the resource.
      if (resourceClaim) await settleResource(resourceClaim);
      if (shared) {
        await finishComputerSession(db, shared, { dirty, unconfirmed, now, stop: stopIfHeld, run });
      } else if (boot) {
        const reason: ComputerStopReason | null = dirty ? "dirty" : scope.signal.aborted ? "aborted" : failed ? "failed" : null;
        let stopped = false;
        if (computer && reason) {
          const outcome = await stopIfHeld(where, computer, reason, run);
          stopped = outcome === "stopped";
          if (outcome === "failed") await recordBotComputer(db, { ...where, state: "error", dirty: true, now: now() });
        } else if (!computer && reason) {
          const cleanup = provisioning && !firewallRequired;
          await recordBotComputer(db, { ...where, state: "error", firewallRequired, ...(cleanup ? { dirty: true } : {}), now: now() });
        }
        await releaseBotComputer(db, { ...where, stopped, now: now() });
      }
    }
  }

  async function runComputer<T>(scope: RunScope<T>, permit: ActionPermit, operation: (session: ComputerSession) => Promise<T>): Promise<T> {
    const started = performance.now();
    const resourceDeadline = scope.resource ? started + computerResourceWaitMs(scope.resource.name, scope.resource.lane, scope.ttlMs) : started;
    if (scope.resource) scope = { ...scope, signal: AbortSignal.any([scope.signal, AbortSignal.timeout(scope.ttlMs)]) };
    const deadline = performance.now() + computerWaitMs(scope.lane ?? "operation", scope.waitMs);
    let replace = false;
    let rejoined = false;
    for (;;) {
      try {
        return await withComputer({ ...scope, waitMs: Math.max(0, deadline - performance.now()) },
          { run: scope, permit, replace, resourceDeadline }, operation);
      } catch (error) {
        if (error instanceof ComputerLaunchBusy) {
          await waitForComputerAdmission(scope.signal, deadline, scope.onAdmissionWait);
          replace = false;
          continue;
        }
        if (error instanceof ComputerJoinError) {
          // The last session retired an unreachable computer, so one more admission boots its replacement.
          if (rejoined) throw error.cause;
          rejoined = true;
          continue;
        }
        if (!(error instanceof ComputerProvisionBusy)) throw error;
        if (replace) await waitForComputerAdmission(scope.signal, deadline, scope.onAdmissionWait);
        replace = true;
      }
    }
  }

  return {
    providerKind: provider.kind,

    async verifyNativePath(scope, path, allowMissing, signal) {
      const active = agentSessions.get(`${scope.userId}:${scope.botId}:${scope.threadId}:${scope.runId}`);
      if (!active || !provider.verifyNativePath) throw new SandboxUnavailableError();
      const { computer, context } = active.session;
      const checkSignal = AbortSignal.any([signal, context.signal]);
      checkSignal.throwIfAborted();
      await provider.verifyNativePath(computer, path, allowMissing, {
        ...context, signal: checkSignal, authority: { ...context.authority, operationId: crypto.randomUUID() },
      });
      checkSignal.throwIfAborted();
    },

    async run(scope, permit, operation) {
      if (scope.ownSignIn === undefined && (!scope.hostAccount || provider.kind !== "docker")) return runComputer(scope, permit, operation);
      const parsed = ProviderIdSchema.safeParse(scope.agentProvider);
      if (!parsed.success || provider.kind !== "docker") throw new SandboxUnavailableError();
      const accountScope = { userId: scope.userId, provider: parsed.data };
      // The account remains fenced past the latest authority the computer could have accepted.
      const admittedAt = now();
      const expiresAt = new Date(admittedAt.getTime() + SANDBOX_AUTHORITY_MAX_TTL_MS + AGENT_LEASE_GRACE_MS);
      const personal = scope.ownSignIn === undefined ? undefined
        : await claimProviderAccountWriter(db, accountScope, scope.ownSignIn, expiresAt, admittedAt);
      const claim = scope.ownSignIn === undefined ? await claimHostProviderAccountWriter(db, accountScope, expiresAt, admittedAt) : personal;
      if (!claim) throw new SandboxBusyError();
      let unconfirmed = false;
      try {
        return await runComputer({ ...scope, ...(personal ? { personalProviderHome: personalProviderHome(personal.account) } : {}),
          accountWriter: { scope: accountScope, id: claim.writer } }, permit, (session) => operation({
          ...session,
          markDirty() { unconfirmed = true; session.markDirty(); },
          markUnconfirmed() { unconfirmed = true; session.markUnconfirmed(); },
        }));
      } finally {
        if (!unconfirmed) await releaseProviderAccountWriter(db, accountScope, claim.writer);
      }
    },

    async start(scope, action) {
      const ttlMs = 90_000;
      await withComputer({ ...scope, ttlMs, signal: AbortSignal.timeout(ttlMs) }, { action }, async () => {});
    },

    async maintain(scope, operation) {
      if (!provider.workspaceOperation) throw new SandboxUnavailableError();
      const owner = crypto.randomUUID();
      const leaseMs = WORKSPACE_OPERATION_TIMEOUT_MS + 30_000;
      const claim = await claimBotComputerForMaintenance(db, { ...scope, owner, leaseMs, now: now() });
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
        const maintenance = new AbortController();
        let extending: Promise<void> | undefined;
        const heartbeat = setInterval(() => {
          if (extending) return;
          extending = renewBotComputerMaintenance(db, { ...held, generation, now: now(), leaseMs })
            .then((renewed) => { if (!renewed) maintenance.abort(); }, () => maintenance.abort())
            .finally(() => { extending = undefined; });
        }, 30_000);
        try {
          const response = await provider.workspaceOperation(scope.botId, {
            operation, ownerKey: computerOwnerKey(deployment, scope.userId, scope.botId), generation, fence: claim.fence,
          }, maintenance.signal);
          if (!WorkspaceMaintenanceResultSchema.safeParse(await response.json().catch(() => null)).success) throw new SandboxUnavailableError();
        } finally {
          clearInterval(heartbeat);
          await extending;
        }
        reserved = await bootMaintainedBotComputer(db, { ...held, generation, now: now(), leaseMs: ttlMs + 30_000 });
        if (!reserved) throw new SandboxBusyError();
      } catch (error) {
        const unmodified = error instanceof SandboxInUseError ||
          error instanceof SandboxRequestError && (error.code === "not_found" || error.code === "too_large" || error.code === "insufficient_space") ||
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
      const admitted = await admitBotComputerSession(db, {
        ...scope, ...access, id: owner, providerKind: provider.kind, jobGeneration: generation,
        lane: "operation", cliLimit, leaseMs: scope.ttlMs + AGENT_LEASE_GRACE_MS, now: now(),
      });
      if (admitted === "busy") throw new SandboxBusyError();
      if (admitted === "not_found" || admitted.kind !== "session") throw new SandboxRequestError("not_found");
      const { session } = admitted;
      try {
        return await provider.commandJob(scope.botId, {
          ownerKey: computerOwnerKey(deployment, scope.userId, scope.botId), generation, fence: session.row.fence, action, jobId,
          authority: computerAuthority(scope, session.row, session.id, scope.ttlMs, now(), scope.runId, session.row.sessionCapacity !== null),
        }, permit, scope.signal);
      } finally {
        await finishComputerSession(db, session, { dirty: false, now, stop: stopIfHeld, preserveActivity: action === "status" });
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
          : await stopIfHeld(claim, { providerRef: row.providerRef ?? "", generation: row.generation },
            row.dirty ? "dirty" : crashed ? "failed" : "idle", undefined, row.dirty, crashed);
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
      return stopped ? "removed" : outcome === "lost" || outcome === "busy" ? "busy" : "failed";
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

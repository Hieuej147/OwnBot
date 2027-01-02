import { setTimeout as delay } from "node:timers/promises";
import { EventType, type BaseEvent } from "@ag-ui/core";
import { AgentStdioError, ProviderTurnError, CLI_APPROVAL_WAIT_SECONDS, PROVIDER_PERMISSION_MAX_BYTES, type ActionCheck, type ActionGateway, type GovernedAction, SandboxRequestError, SandboxUnavailableError } from "@ownbot/adapter-kit";
import { checkWebUrl, webHost } from "@ownbot/adapters";
import { FETCH_URL_TOOL, PROVIDER_SESSION_TOOL, ProviderToolQualifierSchema, READ_SKILL_TOOL, RUN_AGENT_TOOL, SANDBOX_AUTHORITY_MAX_TTL_MS, VAULT_REQUEST_EVENT, WEB_SEARCH_TOOL, isProviderSessionTool, providerWebTool, redactCliOutput, relativePathProblem, type ActionIntent, type ProviderId, type ProviderNativeToolMode, type RunLease } from "@ownbot/contracts";
import { cancelCliApproval, cliApprovalDecision, cliQuestionAnswer, createCliApproval, createCliQuestion, insertAuditEvent, settleInterruptInTransaction, transitionEffect, withRunLease, type Db, type DbTransaction } from "@ownbot/db";
import { ActionRefusedError } from "../gateway/gateway.ts";
import { logEvent } from "../logging/logger.ts";
import { argumentsFingerprint } from "../tools/fingerprint.ts";
import { GatewayModelIdSchema, GatewayModelLaunchProviderSchema, ModelGatewayProviderSchema } from "@ownbot/contracts";
import { openModelGateway, type ModelGatewaySelection } from "./model-gateway.ts";
import { ApprovalPending, safeCliJson, type RunActionScope } from "../tools/governed.ts";
import type { SandboxLifecycle } from "../sandbox/lifecycle.ts";
import { ComputerLaunchBusy } from "../sandbox/session-admission.ts";
import type { ComputerSessionLane } from "@ownbot/contracts";
import { DialRefusedError, type FrameSink } from "./agent-runtime.ts";
import { openProviderProcess } from "./provider-process.ts";
import { type CliRunAccess } from "./cli-runtime.ts";
import type { EnabledSkill } from "@ownbot/db";

export interface CliSandboxAccess {
  lifecycle: SandboxLifecycle;
  provider: string;
  ownSignIn?: number;
  hostAccount?: boolean;
  modelGateway?: ModelGatewaySelection;
}

export function cliComputerProfile({ provider, ownSignIn, hostAccount, modelGateway }: CliSandboxAccess) {
  return { profile: "agent" as const, agentProvider: provider, ownSignIn, hostAccount, modelGateway: Boolean(modelGateway) };
}

const native: ReadonlyMap<string, { name: string; intent: ActionIntent }> = new Map([
  ["Bash", { name: "run_command", intent: "write" }],
  ["Read", { name: "read_file", intent: "read" }],
  ["Glob", { name: "list_files", intent: "read" }],
  ["Grep", { name: "list_files", intent: "read" }],
  ["Edit", { name: "write_file", intent: "write" }],
  ["Write", { name: "write_file", intent: "write" }],
  ["MultiEdit", { name: "write_file", intent: "write" }],
  ["NotebookEdit", { name: "write_file", intent: "write" }],
  ["NotebookRead", { name: "read_file", intent: "read" }],
  ["LS", { name: "list_files", intent: "read" }],
  ["Skill", { name: READ_SKILL_TOOL, intent: "read" }],
  [RUN_AGENT_TOOL, { name: RUN_AGENT_TOOL, intent: "write" }],
]);

function nativeNetworkAction(tool: typeof FETCH_URL_TOOL | typeof WEB_SEARCH_TOOL | typeof RUN_AGENT_TOOL, args: Record<string, unknown>, toolCallId: string): ActionCheck & { args: Record<string, unknown> } | undefined {
  if (tool === WEB_SEARCH_TOOL) {
    if (typeof args.query !== "string" || !args.query.trim()) return;
    return { tool, intent: "fetch", toolCallId, args, target: {}, nativeProviderTool: true };
  }
  const url = typeof args.url === "string" ? checkWebUrl(args.url) : null;
  if (!url) return;
  const target = { host: webHost(url) };
  const method = typeof args.method === "string" ? args.method.toUpperCase() : args.method;
  if (tool === FETCH_URL_TOOL && (method === undefined || method === "GET" || method === "HEAD")) {
    return { tool, intent: "fetch", toolCallId, args, target, nativeProviderTool: true };
  }
  return { tool: RUN_AGENT_TOOL, intent: "write", toolCallId, args: tool === RUN_AGENT_TOOL ? args : { tool, rawInput: args }, target };
}

function nativeWorkspacePath(raw: unknown, provider: ProviderId, cwd?: string): string | undefined {
  if (typeof raw !== "string" || raw.startsWith("~") || (provider === "pi" && /^[@\s]/u.test(raw))) return;
  let path = raw === "/workspace" ? "." : raw.replace(/^\/workspace\//, "");
  if (relativePathProblem(path) !== null) return;
  if (!raw.startsWith("/") && cwd !== undefined && cwd !== "/workspace") {
    if (!cwd.startsWith("/workspace/")) return;
    const base = cwd.slice("/workspace/".length).replace(/\/$/, "");
    if (base) path = path === "." ? base : `${base}/${path}`;
  }
  if (relativePathProblem(path) === null) return path;
}

function nativeAction(provider: ProviderId, toolName: string, input: unknown, toolCallId: string, cwd?: string, skills: readonly EnabledSkill[] = []): (ActionCheck & { args: Record<string, unknown>; nativePaths?: string[] }) | undefined {
  const web = providerWebTool(toolName);
  const known = native.get(toolName);
  if (!web && !known && !/^[\w.:/-]{1,200}$/.test(toolName)) return;
  const tool = known ?? { name: RUN_AGENT_TOOL, intent: "write" as const };
  const raw = web || known ? input : { tool: toolName, rawInput: input };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const args = raw as Record<string, unknown>;
  if (!web && !known && input && typeof input === "object" && !Array.isArray(input) &&
    isProviderSessionTool(provider, toolName, input as Record<string, unknown>)) {
    return { tool: RUN_AGENT_TOOL, intent: "read", toolCallId, args, target: {}, nativeProviderTool: "internal" };
  }
  if (web || (toolName === RUN_AGENT_TOOL && args.kind === "network")) {
    return nativeNetworkAction(web ?? RUN_AGENT_TOOL, args, toolCallId);
  }
  if (toolName === "Skill") {
    const skill = skills.find((entry) => args.skill === `ownbot:${entry.slug}`);
    if (!skill) return;
    const target = { skillId: skill.skillId, revisionId: skill.revisionId };
    return { tool: tool.name, intent: tool.intent, toolCallId, args: target, target };
  }
  const sandboxCommand = tool.name === "run_command";
  const command = sandboxCommand
    ? typeof args.command === "string" ? args.command : undefined
    : tool.name === RUN_AGENT_TOOL && args.kind === "execute" ? JSON.stringify(args.rawInput ?? null) : undefined;
  const pathless = sandboxCommand || tool.name === RUN_AGENT_TOOL;
  if (pathless) {
    if (sandboxCommand && !command) return;
    return { tool: tool.name, intent: tool.intent, toolCallId, args, command, nativeProviderTool: true, target: {} };
  }
  const path = nativeWorkspacePath(args.file_path ?? args.notebook_path ?? args.path ?? (tool.name === "list_files" ? "." : undefined), provider, cwd);
  if (path === undefined) return;
  const nativePaths = [path];
  if (provider === "codex" && toolName === "Edit" && args.kind && typeof args.kind === "object") {
    const kind = args.kind as Record<string, unknown>;
    const destination = kind.movePath ?? kind.move_path;
    if (destination != null) {
      const destinationPath = nativeWorkspacePath(destination, provider);
      if (destinationPath === undefined) return;
      if (destinationPath !== path) nativePaths.push(destinationPath);
    }
  }
  return {
    tool: tool.name, intent: tool.intent, toolCallId, args, nativeProviderTool: true,
    target: { path: redactCliOutput(path) }, policyPath: path, nativePaths,
  };
}

type RunPermissionContext = {
  db: Db;
  scope: RunActionScope;
  lease: RunLease | undefined;
  push: FrameSink;
  signal: AbortSignal;
  waitForPerson?: () => () => void;
};

export function createRunQuestion({ db, scope, lease, push, signal, waitForPerson }: RunPermissionContext): CliRunAccess["ask"] {
  const change = <T>(action: (tx: DbTransaction) => Promise<T>, allowStop = false) => lease
    ? withRunLease(db, lease, scope, action, { allowStop })
    : db.transaction(action);
  return async (pending, anchorMessageId, requestSignal) => {
    const waitSignal = requestSignal ? AbortSignal.any([signal, requestSignal]) : signal;
    const protectedRequest = "secretPrompt" in pending.prompt;
    const event = protectedRequest ? VAULT_REQUEST_EVENT : "ownbot.cli.question";
    waitSignal.throwIfAborted();
    const expiresAt = new Date(Date.now() + CLI_APPROVAL_WAIT_SECONDS * 1000);
    const { id: interruptId } = await change((tx) => createCliQuestion(tx, {
      ...scope, toolCallId: pending.toolCallId, anchorMessageId, ...pending.prompt, expiresAt, originalToolName: pending.originalToolName,
    }));
    const resumeIdle = waitForPerson?.();
    try {
      await push({ type: EventType.CUSTOM, name: event, value: { interruptId } } as BaseEvent);
      for (;;) {
        waitSignal.throwIfAborted();
        const answer = await cliQuestionAnswer(db, scope, interruptId);
        waitSignal.throwIfAborted();
        if (answer?.status === "expired") {
          // An answer may have committed before the deadline while the poll was reading.
          await change((tx) => settleInterruptInTransaction(tx, { ...scope, interruptId, to: "expired" }));
          return await cliQuestionAnswer(db, scope, interruptId) ?? answer;
        }
        if (answer) return answer;
        await delay(150, undefined, { signal: waitSignal });
      }
    } finally {
      resumeIdle?.();
      if (!(lease && protectedRequest && waitSignal.reason === "shutdown")) {
        await change((tx) => settleInterruptInTransaction(tx, { ...scope, interruptId, to: "cancelled", resolvedByRunId: null }), true).catch(() => {});
      }
      if (!signal.aborted) await push({ type: EventType.CUSTOM, name: `${event}.settled`, value: { interruptId } } as BaseEvent);
    }
  };
}

export function createRunApproval({ db, scope, lease, push, signal, waitForPerson }: RunPermissionContext): CliRunAccess["approve"] {
  const change = <T>(action: (tx: DbTransaction) => Promise<T>, allowStop = false) => lease
    ? withRunLease(db, lease, scope, action, { allowStop })
    : db.transaction(action);

  return async (pending, anchorMessageId, requestSignal) => {
    const waitSignal = requestSignal ? AbortSignal.any([signal, requestSignal]) : signal;
    waitSignal.throwIfAborted();
    const expiresAt = new Date(Date.now() + CLI_APPROVAL_WAIT_SECONDS * 1000);
    const interrupt = await change((tx) => createCliApproval(tx, {
      ...scope, toolCallId: pending.toolCallId, anchorMessageId, tool: pending.tool, intent: pending.intent,
      decidedAuditId: pending.auditId, argsFingerprint: pending.argsFingerprint, expiresAt,
      handOffReason: pending.handOffReason === undefined ? undefined : redactCliOutput(pending.handOffReason),
      skillPreview: pending.skillPreview,
    }));
    const effectId = interrupt.effectId!;
    const resumeIdle = waitForPerson?.();
    try {
      await push({
        type: EventType.CUSTOM, name: "ownbot.cli.approval",
        value: { interruptId: interrupt.id, tool: pending.tool },
      } as BaseEvent);
      for (;;) {
        waitSignal.throwIfAborted();
        const approved = await cliApprovalDecision(db, scope, interrupt.id, pending.auditId);
        if (approved === "done_by_person" || approved === "expired") return approved;
        if (approved !== undefined) return approved ? {
          effectId, approvedAuditId: approved.auditId, approvedTarget: approved.target,
        } : null;
        if (Date.now() >= expiresAt.getTime()) return "expired";
        await delay(150, undefined, { signal: waitSignal });
      }
    } finally {
      resumeIdle?.();
      await change((tx) => cancelCliApproval(tx, interrupt), true).catch(() => {});
      if (!signal.aborted) await push({ type: EventType.CUSTOM, name: "ownbot.cli.approval.settled", value: { interruptId: interrupt.id } } as BaseEvent);
    }
  };
}

export function cliPermissions(options: RunPermissionContext & {
  gateway: ActionGateway;
  provider: ProviderId;
  nativeTools?: ProviderNativeToolMode;
  skills?: readonly EnabledSkill[];
  lane?: ComputerSessionLane;
  waitForComputer?: () => () => void;
  onComputerReady?: () => void;
  /** The bot's computer and provider: absent, a launch fails before anything starts. */
  sandbox?: CliSandboxAccess;
}): CliRunAccess {
  const { db, scope, lease, gateway, push, signal } = options;
  const change = <T>(action: (tx: DbTransaction) => Promise<T>, allowStop = false) => lease
    ? withRunLease(db, lease, scope, action, { allowStop })
    : db.transaction(action);
  const approve = createRunApproval(options);
  const ask = createRunQuestion(options);
  const showCall = async (tool: string, toolCallId: string, data: string) => {
    const anchorMessageId = crypto.randomUUID();
    await push({ type: EventType.TOOL_CALL_START, toolCallId, toolCallName: tool, parentMessageId: anchorMessageId } as BaseEvent);
    await push({ type: EventType.TOOL_CALL_ARGS, toolCallId, delta: data } as BaseEvent);
    await push({ type: EventType.TOOL_CALL_END, toolCallId } as BaseEvent);
    return anchorMessageId;
  };
  const access: CliRunAccess = {
    ...(options.nativeTools ? { nativeTools: options.nativeTools } : {}),
    approve,
    ask,
    async observe({ tool, toolCallId, provider }) {
      await change((tx) => insertAuditEvent(tx, {
        userId: scope.userId, botId: scope.botId, threadId: scope.threadId, runId: scope.runId, toolCallId,
        initiatorKind: scope.initiator, eventType: "action.observed", action: tool,
        intent: providerWebTool(tool) ? "fetch" : native.get(tool)?.intent ?? "write", target: { provider },
        decision: "observed", decisionSource: "provider_observation", carriedOut: false,
      }), true);
    },
    ...governedProviderLaunch({ scope, gateway, sandbox: options.sandbox, skills: options.skills,
      lane: options.lane, waitForComputer: options.waitForComputer, onComputerReady: options.onComputerReady, lease }),
    async permission(request, requestSignal) {
      const toolCallId = crypto.randomUUID();
      // A tool OwnBot does not know (a coding CLI has many) is asked about as a generic provider tool.
      const nativeStep = nativeAction(options.provider, request.tool, request.input, toolCallId, request.cwd, options.skills);
      if (!nativeStep) {
        await gateway.refuseUnknownTool(scope, { tool: providerWebTool(request.tool) ?? native.get(request.tool)?.name ?? "cli_unknown_tool", toolCallId });
        return { allowed: false, reason: "unknown_tool" };
      }
      const { tool, intent, args } = nativeStep;
      const toolName = request.providerTool === undefined ? request.tool : request.providerTool;
      const qualifier = tool === RUN_AGENT_TOOL && toolName && redactCliOutput(toolName) === toolName
        ? ProviderToolQualifierSchema.safeParse({ provider: options.provider, providerTool: toolName }).data : undefined;
      const identity = tool === RUN_AGENT_TOOL ? { provider: options.provider, ...qualifier } : {};
      const fullArguments = JSON.stringify({ tool: request.tool, input: request.input, cwd: request.cwd });
      const fullBytes = Buffer.byteLength(fullArguments);
      const data = fullBytes > PROVIDER_PERMISSION_MAX_BYTES ? ""
        : safeCliJson(tool === RUN_AGENT_TOOL ? { ...args, ...identity } : request.input);
      if (fullBytes > PROVIDER_PERMISSION_MAX_BYTES || Buffer.byteLength(data) > PROVIDER_PERMISSION_MAX_BYTES) {
        await change((tx) => insertAuditEvent(tx, {
          userId: scope.userId, botId: scope.botId, threadId: scope.threadId, runId: scope.runId, toolCallId,
          initiatorKind: scope.initiator, eventType: "action.decided", action: tool, intent,
          target: { provider: options.provider }, decision: "deny", decisionSource: "provider_arguments_too_large", carriedOut: false,
        }));
        return { allowed: false, reason: "too_long" };
      }
      const fingerprint = argumentsFingerprint(fullArguments);
      if (!fingerprint) return { allowed: false, reason: "unknown_tool" };
      let anchor = nativeStep.nativeProviderTool === "internal" ? undefined : await showCall(tool, toolCallId, data);
      const target = { ...nativeStep.target, ...identity };
      const { nativePaths, ...step } = nativeStep;
      const action: GovernedAction<object, boolean> = {
        ...step,
        target,
        // Jailed Bash can create links to paths only the native CLI can open, so lexical
        // policy paths need a containment check on the CLI's computer, including after approval.
        ...(nativePaths === undefined ? {} : { prepareTarget: async () => {
          try {
            if (!options.sandbox) throw new SandboxUnavailableError();
            const checkSignal = requestSignal ? AbortSignal.any([signal, requestSignal]) : signal;
            for (const path of nativePaths) {
              await options.sandbox.lifecycle.verifyNativePath(scope, path, intent === "write", checkSignal);
            }
          } catch {
            throw new NativePathRefusedError();
          }
          return target;
        } }),
        execute: async (_args, permit) => {
          gateway.redeem(permit);
          signal.throwIfAborted();
          requestSignal?.throwIfAborted();
          return true;
        },
      };
      try {
        const first = await gateway.govern(scope, action);
        if (first.status === "completed") return { allowed: first.result, ...(anchor ? { toolCallId } : {}) };
        if (!first.auditId) return { allowed: false, reason: "blocked_by_rule", ...(anchor ? { toolCallId } : {}) };
        anchor ??= await showCall(tool, toolCallId, data);
        const handOffReason = first.status === "hand_off_required" ? first.reason : undefined;
        const accepted = await approve(new ApprovalPending(toolCallId, tool, intent, first.auditId, fingerprint, undefined, handOffReason), anchor, requestSignal);
        if (accepted === "done_by_person") return { allowed: false, toolCallId, doneByPerson: true };
        if (accepted === "expired") return { allowed: false, toolCallId, reason: "approval_expired" };
        if (!accepted) return { allowed: false, toolCallId, reason: "denied_by_person" };
        if (first.status === "hand_off_required") return { allowed: false, toolCallId, reason: "blocked_by_rule" };
        const result = await gateway.govern(scope, {
          ...action, approval: { auditId: accepted.approvedAuditId },
          execute: async (args, permit) => {
            const allowed = await action.execute(args, permit);
            const moved = await change((tx) => transitionEffect(tx, {
              ...scope, effectId: accepted.effectId, to: "executing", executedRunId: scope.runId,
            }));
            return allowed && moved.ok;
          },
        });
        return result.status === "completed" && result.result
          ? { allowed: true, toolCallId } : { allowed: false, toolCallId, reason: "blocked_by_rule" };
      } catch (error) {
        if (error instanceof ActionRefusedError || error instanceof NativePathRefusedError) {
          return { allowed: false, reason: "blocked_by_rule", ...(anchor ? { toolCallId } : {}) };
        }
        throw error;
      }
    },
  };
  return access;
}

class NativePathRefusedError extends Error {}

export function governedProviderLaunch({ scope, gateway, sandbox, skills, waitMs, lease, lane = "interactive", waitForComputer, onComputerReady, modelGatewayProbe = false }: {
  scope: RunActionScope;
  gateway: ActionGateway;
  sandbox?: CliSandboxAccess;
  skills?: readonly EnabledSkill[];
  waitMs?: number;
  lane?: ComputerSessionLane;
  waitForComputer?: () => () => void;
  onComputerReady?: () => void;
  lease?: RunLease;
  modelGatewayProbe?: boolean;
}): Pick<CliRunAccess, "launch" | "drain"> {
  /**
   * Starts the provider CLI in the bot's agent computer, decided and audited first (action
   * provider_session, like a remote agent's dial). The computer stays claimed while the CLI runs;
   * the process resolves once its stdio is open, and a process that left strays marks it dirty.
   */
  const pending = new Set<Promise<unknown>>();
  let agentVersion: string | undefined;
  const launch: CliRunAccess["launch"] = (args, launchSignal, relay, timings, model) => new Promise((resolve, reject) => {
    if (!sandbox) {
      reject(new SandboxUnavailableError());
      return;
    }
    // An id the CLI config could not carry leaves the computer's default model for that CLI.
    const gatewayModel = GatewayModelLaunchProviderSchema.safeParse(sandbox.provider).success
      ? GatewayModelIdSchema.safeParse(model).data : undefined;
    let opened = false;
    const governed = gateway.govern(scope, {
      tool: PROVIDER_SESSION_TOOL, intent: "fetch", toolCallId: null, target: { host: sandbox.provider }, args: undefined,
      execute: async (_args, permit) => {
        gateway.redeem(permit);
        const ids = { userId: scope.userId, botId: scope.botId, threadId: scope.threadId, runId: scope.runId };
        let resumeIdle: (() => void) | undefined;
        await sandbox.lifecycle.run({
          ...ids, ...cliComputerProfile(sandbox), signal: launchSignal, ttlMs: SANDBOX_AUTHORITY_MAX_TTL_MS,
          skills, agentVersion, waitMs, runLease: lease, lane,
          onProvisioned(ensureMs, fresh) {
            if (timings && timings.ensureMs === undefined) {
              timings.ensureMs = ensureMs;
              timings.warm = !fresh;
            }
          },
          onAdmissionWait(waiting) {
            if (waiting) resumeIdle = waitForComputer?.();
            else { resumeIdle?.(); resumeIdle = undefined; }
          },
        }, permit, async ({ computer, provider, context, personalProviderHome, markDirty, markUnconfirmed, markWorkspacePending, keepAgentAlive }) => {
          onComputerReady?.();
          agentVersion ??= computer.agentVersion;
          if (!provider.openAgentStdio) throw new SandboxUnavailableError();
          let dialled = false;
          const report = (error: unknown) => {
            if (context.signal.aborted || !(error instanceof AgentStdioError || error instanceof SandboxRequestError)) return;
            const detail = error instanceof AgentStdioError ? error.detail : undefined;
            logEvent({
              event: "sandbox.stdio_failed", provider: sandbox.provider, botId: scope.botId, generation: computer.generation,
              threadId: scope.threadId, runId: scope.runId, reason: error instanceof AgentStdioError ? error.reason : error.code,
              exitCode: detail?.code ?? undefined, signal: detail?.signal,
            });
          };
          try {
            // A running computer is reused without provisioning, so no ensure time was reported.
            if (timings) timings.warm ??= true;
            const spawnStart = performance.now();
            const mode = sandbox.modelGateway;
            const inference = mode && await (async () => {
              if (!lease && !modelGatewayProbe) throw new SandboxUnavailableError();
              return openModelGateway(ModelGatewayProviderSchema.parse(sandbox.provider), mode, {
                ...(lease ?? { userId: scope.userId, threadId: scope.threadId, runId: scope.runId,
                  owner: scope.userId, fence: context.authority.fence }),
                botId: scope.botId, generation: computer.generation, computerFence: context.authority.fence,
                sessionId: context.authority.sessionId ?? context.authority.operationId,
              }, context.signal, modelGatewayProbe).catch((error: unknown) => {
                context.signal.throwIfAborted();
                if (error instanceof ProviderTurnError) throw error;
                throw new ProviderTurnError("unavailable", "Model gateway admission refused");
              });
            })();
            await markWorkspacePending();
            context.signal.throwIfAborted();
            dialled = true;
            const stdio = await provider.openAgentStdio(computer, {
              profile: sandbox.provider, args, ...(personalProviderHome ? { personalProviderHome } : {}), ...(relay ? { relay: true } : {}),
              ...(inference ? { modelGateway: inference.mode, ...(inference.piBackend ? { piBackend: inference.piBackend } : {}) } : {}),
              ...(inference && gatewayModel ? { gatewayModel } : {}),
            }, permit, context);
            keepAgentAlive?.(stdio);
            const process = await openProviderProcess(stdio, relay, inference ? inference.forward : undefined);
            if (timings) timings.spawnMs ??= Math.round(performance.now() - spawnStart);
            opened = true;
            // A retry can claim the computer as soon as this launch has released it.
            resolve({ ...process, exited: process.exited.then(async (code) => {
              await governed.catch(() => {});
              return code;
            }) });
            const exit = await process.result;
            if (exit.clean === undefined) markUnconfirmed();
            else if (!exit.clean) markDirty();
            report(exit.failure);
          } catch (error) {
            if (!opened && error instanceof SandboxRequestError && error.code === "busy") throw new ComputerLaunchBusy();
            if (dialled && !(error instanceof ProviderTurnError)) markUnconfirmed();
            report(error);
            throw error;
          }
        });
      },
    });
    pending.add(governed);
    void governed.then((outcome) => {
      if (outcome.status !== "completed" && !opened) reject(new DialRefusedError());
    }, (error: unknown) => {
      if (!opened) reject(error instanceof ActionRefusedError ? new DialRefusedError() : error);
    }).finally(() => pending.delete(governed));
  });

  return { launch, drain: async () => { await Promise.allSettled(pending); } };
}

import { KUBERNETES_CLI_SIGNIN_UNAVAILABLE, PROVIDER_RUN_ERROR_MESSAGES } from "@ownbot/contracts";
import type { ComputerProviderKind, AgentRelayResponse, AgentStdioFailure, AgentStdioOutput, ComputerError, EgressPolicy, FileEntry, ProcessFrame, SandboxAuthority, SandboxProfile, StopRequest, VisualMediaKind } from "@ownbot/contracts";
import type { ActionPermit } from "./interfaces.ts";
import type { DesktopDispatch, DesktopResult } from "@ownbot/contracts";
import type { NativeSkillSnapshot } from "@ownbot/contracts";
import type { CommandJobStatus, SupervisorJobRequest, WorkspaceRequest } from "@ownbot/contracts";

/**
 * The sandbox port is adapted from rakazo's SandboxProvider. Provisioning comes before session
 * preparation. The port streams command results and provides file, desktop and stop operations.
 */

export type ComputerKind = ComputerProviderKind | "none";

/** A bot's computer as the provider knows it. Holds no token or endpoint: it may reach logs and the database. */
export interface ComputerRef {
  /** The bot_computers row. */
  id: string;
  botId: string;
  kind: ComputerKind;
  /** The provider's own name for it (a container name); never taken from the model. */
  providerRef: string;
  generation: number;
  /** Created by this provision (not found running). */
  fresh: boolean;
  sessionCapacity?: number;
  /** The locked CLI version mounted for this claim, if the supervisor reports one. */
  agentVersion?: string;
}

/** Who acts on a computer: built by the worker from the database, never from a model or a client. */
export interface SandboxContext {
  userId: string;
  botId: string;
  signal: AbortSignal;
  /** What this operation may do (the computer checks it); a lifecycle step has one of its own. */
  authority: SandboxAuthority;
  fileMaxBytes?: number;
  keepFileTransferAlive?(renewAuthority: (authority: SandboxAuthority) => Promise<boolean>, stop: () => void): void;
}

/** One event of a running command: output, then exactly one exit. */
export type ProcessEvent = ProcessFrame;

export interface CommandRequest {
  /** Run by the computer as `/bin/bash --noprofile --norc -c <command>`, from an empty environment. */
  command: string;
  /** Relative to the workspace. */
  cwd?: string;
  timeoutMs: number;
}

export interface ProvisionRequest {
  botId: string;
  /** sha256 of (deployment, user, bot): what the supervisor labels and checks ownership by. */
  ownerKey: string;
  /** Kubernetes chooses the owner or member runtime before looking up the pod. */
  requiredRuntime?: "owner" | "member";
  sharedWorkspace?: true;
  memberComputer?: true;
  /** Team machine identity and the shared mount authorized by the actor's Team bot access. */
  teamKey?: string;
  teamShared?: true;
  generation: number;
  fence: number;
  join?: true;
  /** The bot's effective network policy (owner ∩ operator, from the database), enforced by its own proxy. */
  egress: EgressPolicy;
  profile?: SandboxProfile;
  /** Agent profile only: the provider whose locked runtime and sign-in the computer mounts. */
  agentProvider?: string;
  personalProviderHome?: import("@ownbot/contracts").PersonalProviderHome;
  /** Reuse the locked version already selected for this run. */
  agentVersion?: string;
  modelGateway?: true;
  skills?: NativeSkillSnapshot;
}

export type AgentStdioLaunch = {
  profile: string; cwd?: string; args?: string[]; relay?: boolean;
  modelGateway?: import("@ownbot/contracts").ModelGatewayMode;
  piBackend?: import("@ownbot/contracts").PiGatewayBackend;
  gatewayModel?: string;
  personalProviderHome?: ProvisionRequest["personalProviderHome"];
};

export interface AgentStdioSession {
  events: AsyncIterable<AgentStdioOutput>;
  writeStdin(data: Uint8Array): Promise<void>;
  closeStdin(): Promise<void>;
  /** Answers one mcp_request frame of the session's relay. */
  answerRelay(response: AgentRelayResponse): Promise<void>;
  answerModel?(response: import("@ownbot/contracts").AgentModelReply): Promise<void>;
  /** Present only when the computer announces support. Resolves after the computer acknowledges the authority. */
  renewAuthority?(authority: SandboxAuthority): Promise<boolean>;
  stop(): void;
}

/** A fixed, safe reason from the provider's transport or process. No CLI output belongs here. */
export class AgentStdioError extends Error {
  constructor(readonly reason: AgentStdioFailure | "connection_timeout" | "connection_refused" | "connection_lost"
    | "invalid_output" | "shutdown_timeout" | "process_exited" | "relay_missing",
    readonly detail?: { code: number | null; signal?: number }) {
    const exit = detail?.code != null ? ` (exit ${detail.code})` : detail?.signal !== undefined ? ` (signal ${detail.signal})` : "";
    super(`Agent stdio: ${reason}${exit}`);
    this.name = "AgentStdioError";
  }
}

/** No computer can be reached (provider none, Docker or the supervisor down): nothing ran. Fixed message. */
export class SandboxUnavailableError extends Error {
  constructor(readonly reason?: "egress_firewall_required" | "skills_snapshot_invalid" | "provider_config_invalid" | "provider_not_installed" | "provider_pin_not_installed" | "provider_private_only" | "backup_failed" | "kubernetes_takeover_unavailable" | "kubernetes_cli_signin_unavailable") {
    super(reason === "egress_firewall_required" ? PROVIDER_RUN_ERROR_MESSAGES.egressFirewallRequired
      : reason === "skills_snapshot_invalid" ? PROVIDER_RUN_ERROR_MESSAGES.skillsSnapshotInvalid
      : reason === "provider_config_invalid" ? PROVIDER_RUN_ERROR_MESSAGES.providerConfigInvalid
      : reason === "provider_not_installed" ? PROVIDER_RUN_ERROR_MESSAGES.notInstalled
      : reason === "provider_pin_not_installed" ? PROVIDER_RUN_ERROR_MESSAGES.pinNotInstalled
      : reason === "provider_private_only" ? PROVIDER_RUN_ERROR_MESSAGES.providerPrivateOnly
      : reason === "kubernetes_takeover_unavailable" ? "Agent-requested desktop takeover is unavailable on Kubernetes."
      : reason === "kubernetes_cli_signin_unavailable" ? KUBERNETES_CLI_SIGNIN_UNAVAILABLE
      : PROVIDER_RUN_ERROR_MESSAGES.sandboxUnavailable);
    this.name = "SandboxUnavailableError";
  }
}

/** Graceful removal was refused because a desktop session still holds the computer. */
export class SandboxInUseError extends Error {
  constructor() {
    super("the sandbox desktop is in use");
    this.name = "SandboxInUseError";
  }
}

// Owner lifecycle actions have their own audit event. Tool operations still use a gateway permit.
type ProvisionPermit = ActionPermit | { ownerAuditId: string };

/** The computer refused the request with one of its fixed errors; nothing of the system's text. */
export class SandboxRequestError extends Error {
  constructor(readonly code: ComputerError) {
    super(`the sandbox refused the request: ${code}`);
    this.name = "SandboxRequestError";
  }
}

/**
 * A bot's sandbox computer. Every effectful method takes the permit of the governed operation it
 * serves, which the caller has redeemed once already: a provider never redeems it again (one
 * operation, one redemption). The lifecycle handles `stop` separately from tool calls and audits
 * the removal.
 */
export interface SandboxProvider {
  exitedComputers?(signal: AbortSignal): Promise<Array<{ providerRef: string; botId: string; generation: number }>>;
  readonly kind: ComputerKind;
  /** Page and desktop operations are implemented by the managed computer only. */
  desktop?(computer: ComputerRef, operation: DesktopDispatch, permit: ActionPermit, context: SandboxContext): Promise<DesktopResult>;
  /** Allocates or reconnects the bot's computer of this generation; the ref comes before any fallible setup. */
  provision(request: ProvisionRequest, permit: ProvisionPermit, context: SandboxContext): Promise<ComputerRef>;
  /** Idempotent: the computer answers, its guard holds, its network is ready and its workspace is there. */
  prepare(computer: ComputerRef, permit: ProvisionPermit, context: SandboxContext): Promise<void>;
  execute(computer: ComputerRef, request: CommandRequest, permit: ActionPermit, context: SandboxContext): AsyncIterable<ProcessEvent>;
  startCommandJob?(computer: ComputerRef, request: CommandRequest, permit: ActionPermit, context: SandboxContext): Promise<CommandJobStatus>;
  commandJob?(botId: string, request: SupervisorJobRequest, permit: ActionPermit, signal: AbortSignal): Promise<CommandJobStatus>;
  workspaceOperation?(botId: string, request: WorkspaceRequest, signal: AbortSignal): Promise<Response>;
  /** Opens the image's named CLI entry point in an agent-profile computer. */
  openAgentStdio?(computer: ComputerRef, request: AgentStdioLaunch, permit: ActionPermit, context: SandboxContext): Promise<AgentStdioSession>;
  listFiles(computer: ComputerRef, path: string, permit: ActionPermit, context: SandboxContext): Promise<{ entries: FileEntry[]; truncated: boolean }>;
  /** Metadata-only containment check on the CLI session's computer. */
  verifyNativePath?(computer: ComputerRef, path: string, allowMissing: boolean, context: SandboxContext): Promise<void>;
  /** UTF-8 text of a regular file, at most `maxBytes`. */
  readFile(computer: ComputerRef, path: string, options: { maxBytes: number }, permit: ActionPermit, context: SandboxContext): Promise<{ content: string; truncated: boolean }>;
  writeFile(computer: ComputerRef, file: { path: string; content: string; append: boolean }, permit: ActionPermit, context: SandboxContext): Promise<{ bytes: number }>;
  fetchVisualMedia?(computer: ComputerRef, input: { url: string; kind: VisualMediaKind; maxBytes: number },
    permit: ActionPermit, context: SandboxContext): Promise<ReadableStream<Uint8Array>>;
  readFileBytes(computer: ComputerRef, path: string, options: { maxBytes: number }, permit: ActionPermit, context: SandboxContext): Promise<{ sizeBytes: number; stream: ReadableStream<Uint8Array> }>;
  writeFileBytes(computer: ComputerRef, file: { path: string; bytes: AsyncIterable<Uint8Array>; sizeBytes: number }, permit: ActionPermit, context: SandboxContext): Promise<{ bytes: number }>;
  /** Removes the computer of this generation (processes and container), keeps the workspace. Idempotent. */
  stop(computer: Pick<ComputerRef, "botId" | "providerRef" | "generation">, request: Omit<StopRequest, "generation">, signal: AbortSignal): Promise<void>;
}

/** The sandbox wire contracts adapters need (adapters depend on adapter-kit only). */
export {
  CommandJobStatusSchema,
  SupervisorJobRequestSchema,
  WorkspaceRequestSchema,
  WorkspaceRevisionsSchema,
  OwnerFileListSchema,
  WORKSPACE_PREVIEW_MAX_BYTES,
  TEAM_COMPUTER_BOTS,
  TEAM_COMPUTER_SHARED,
  CLAUDE_SKILL_PLUGIN_NAME,
  CLAUDE_SKILLS_PATH,
  NativeSkillSnapshotSchema,
  PROVIDER_SKILLS_MODE,
  ProviderIdSchema,
  WORKSPACE_OPERATION_TIMEOUT_MS,
  type SupervisorJobRequest,
  type WorkspaceRequest,
  AGENT_CLI_ARG_MAX_CHARS,
  AGENT_STDIO_MAX_BYTES,
  AGENT_STDIO_MAX_CHUNK,
  AGENT_STDIO_PROTOCOL,
  AGENT_STDIO_RENEWAL_HEADER,
  AGENT_STDIO_PLAN_USAGE_HEADER,
  AGENT_STDIO_OUTPUT_MAX_LINE,
  AGENT_RELAY_REQUEST_MAX_BYTES,
  AgentStdioOutputSchema,
  DESKTOP_BODY_LIMIT,
  DESKTOP_RESPONSE_LIMIT,
  DESKTOP_START_TIMEOUT_MS,
  DESKTOP_TIMEOUT_MS,
  TAKEOVER_TIMEOUT_MS,
  DesktopResultSchema,
  desktopRoute,
  readAgentStdioLines,
  ComputerErrorSchema,
  ComputerHealthSchema,
  SupervisorErrorSchema,
  EnsureResponseSchema,
  EgressPolicySchema,
  InventoryEntrySchema,
  ListResponseSchema,
  ProcessFrameSchema,
  ProviderUsageWindowSchema,
  ReadResponseSchema,
  SANDBOX_LIST_MAX_ENTRIES,
  SANDBOX_OUTPUT_MAX_BYTES,
  WriteResponseSchema,
  VerifyNativePathResponseSchema,
  authorityPayload,
  relativePathProblem,
  type EnsureResponse,
  type StopRequest,
  type FileEntry,
  type SandboxAuthority,
  type ComputerError,
  type ProviderUsageWindow,
  type VisualMediaKind,
  type DesktopDispatch,
  type DesktopOperation,
} from "@ownbot/contracts";
export { logEvent } from "../../contracts/src/logging/logger.ts";
export { skillContentDigest, skillsDigest, verifySkillPackage } from "../../contracts/src/skills.node.ts";
export { computerOwnerKey, signSupervisorRequest, teamComputerKey } from "../../contracts/src/sandbox-supervisor.node.ts";
export { desktopKey, sealDesktopFill, signDesktopOperation } from "../../contracts/src/sandbox-desktop.node.ts";
export { classifyAddress, hostAddress, type AddressClass } from "../../contracts/src/network-address.node.ts";

import type { z } from "zod";
import type { ActionPermit } from "@ownbot/adapter-kit";
import type { UiShowFailure, UiShowResult, ActionIntent, AuditTarget, ComputerResourceLane, InitiatorKind, PolicyContext, RunLease, SkillApprovalPreview, ToolCallErrorCode } from "@ownbot/contracts";
import type { Db, EnabledSkill } from "@ownbot/db";
import type { userComputerForRun } from "../services/user-computer-gateway.ts";
import type { ReportCommand } from "./activity.ts";
import type { ToolResultPage } from "./tool-result-recovery.ts";

/**
 * A governed tool call that did not complete: its "invalid_arguments" are not the call's stored
 * arguments, it was "refused" by the policy (the gateway's fixed message), because it already ran or
 * is no longer authorized, it names an "unknown_tool", or it "failed" (a fixed message: the cause may
 * hold SQL or user content; its name is in the audit row and the log).
 */
export class ToolCallError extends Error {
  constructor(
    readonly code: ToolCallErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ToolCallError";
  }
}

/**
 * A running call found it is no longer authorized, before anything left: its effect ends denied, not
 * failed. The class name is the reason on its action.failed audit row.
 */
export class ToolRefusedError extends ToolCallError {
  constructor(message: string) {
    super("refused", message);
    this.name = "ToolRefusedError";
  }
}

/** What a tool acts on and with: set by the server for the run, never by the model. */
export interface ToolContext {
  db: Db;
  userId: string;
  /** The run's own thread, its bot and the run itself. */
  threadId: string;
  botId: string;
  runId: string;
  skills?: readonly EnabledSkill[];
  userComputer?: { id: string; gateway: ReturnType<typeof userComputerForRun> };
  omitSiteMemories?: true;
  now(): Date;
  /** ActionGateway.redeem of the gateway that issued the permit: called before any effect. */
  redeem(permit: ActionPermit): void;
}

/** What one running call adds to its ToolContext. */
export interface ToolCallContext extends ToolContext {
  toolCallId: string;
  canRequestSecret?: boolean;
  initiator: InitiatorKind;
  resourceLane?: ComputerResourceLane;
  /** Server-owned authority and identity of a write already reserved by the ledger. */
  effect?: ToolEffect;
  /** Stops with the run. */
  signal: AbortSignal;
  /** Suspends run idle tracking during a host-owned interaction. Call the returned function when it ends. */
  waitForPerson?: () => () => void;
  /**
   * Shows the output of a command this call runs while it runs (ACTIVITY_*, contracts activity.ts);
   * absent when the run has nowhere to show it. The call still returns its whole result.
   */
  reportCommand?: ReportCommand;
  showUi?(input: unknown): Promise<unknown>;
  updateUi?(input: unknown): Promise<UiShowResult | UiShowFailure>;
  closeUi?(input: unknown): Promise<UiShowResult | UiShowFailure>;
  renderHtml?(input: unknown): Promise<UiShowResult | UiShowFailure>;
  /** Pages of a result this run shortened (read_tool_result). */
  readToolResult?(input: { id: string; offset?: number | undefined }): ToolResultPage | { error: string };
}

export interface ToolEffect {
  id: string;
  argsFingerprint: string;
  lease?: RunLease;
}

export interface PreparedToolAction {
  target: AuditTarget;
  skillPreview?: SkillApprovalPreview;
  execute(permit: ActionPermit, context: ToolCallContext): Promise<unknown>;
}

export interface ToolPreparationContext extends ToolContext {
  signal: AbortSignal;
  readWorkspace<T>(path: string, read: (permit: ActionPermit) => Promise<T>): Promise<T>;
}

/** What a connector tool adds to a registered tool; the same shape for every provider. */
export interface ConnectorToolInfo {
  /** The provider's id ("mcp", "composio"). */
  readonly provider: string;
  /** Where it comes from (an MCP server's slug, a Composio toolkit): the lazy catalog's source. */
  readonly group: string;
  /** Its name at the provider (an MCP tool's name on its server, a Composio slug). */
  readonly remoteName: string;
  /** The provider may shorten names: an approval also carries `remoteName`, so the person sees the real one. */
  readonly shortensNames: boolean;
  /** What policy rules match it on besides name, intent and initiator (rules on `servers`, `composioToolkits`). */
  readonly policyScope: Pick<PolicyContext, "server" | "composioToolkit">;
}

/** A tool as the governed layer sees it: `describe` and `execute` get input `inputSchema` parsed. */
export type ToolSurface = "chat" | "task" | "routine" | "group";

export interface RegisteredTool {
  /** Fixed tools declare their eligible execution surfaces. */
  readonly surfaces?: readonly ToolSurface[];
  readonly name: string;
  readonly description: string;
  /** Detailed, host-owned workflow instructions, loaded with the schema rather than every prompt. */
  readonly guidance?: readonly string[];
  readonly area?: string;
  /** Deferred built-ins are found through the catalog. Connector visibility uses the run's limit. */
  readonly exposure?: "direct" | "deferred";
  readonly inputSchema: z.ZodTypeAny;
  /** A previous schema accepted only for persisted approvals. */
  readonly legacyApprovedInputSchema?: z.ZodTypeAny;
  readonly intent: ActionIntent;
  /** Each call is recorded in the effect ledger before it runs, and never runs twice. */
  readonly recordsEffect: boolean;
  /** Read-only recovery for a write that committed its own durable receipt. */
  recoverCommitted?(context: ToolContext, effect: ToolEffect): Promise<unknown | undefined>;
  /** What the model is told about the input, when `inputSchema` cannot say it (a remote's own schema). */
  readonly jsonSchema?: Record<string, unknown>;
  /** Set on a tool a connector provider lists (MCP, Composio, …); absent on a built-in tool. */
  readonly connector?: ConnectorToolInfo;
  /**
   * The lazy catalog's execute wrapper: maps a call to the tool it names before anything is decided, so
   * the wrapper itself never runs. Throws a ToolCallError when the catalog has no such tool.
   */
  readonly resolveCall?: (args: unknown) => RegisteredTool;
  describe(args: unknown, context: ToolContext): AuditTarget;
  /** Resolve the exact proposal before asking the owner, and again before applying an approval. */
  prepare?(args: unknown, context: ToolPreparationContext): Promise<PreparedToolAction>;
  /** The command line a Boundaries rule sees as `command` (run_command); never recorded. */
  commandLine?(args: unknown): string;
  /**
   * Facts recorded with each decision that no approval is about (OBSERVED_TARGET_KEYS: the computer
   * generation the decision expects): added to the audit target, never compared when an approved
   * call resumes, so an approval asked before or on another computer generation still holds.
   */
  observedTarget?(context: ToolContext): Promise<AuditTarget>;
  execute(args: unknown, permit: ActionPermit, context: ToolCallContext): Promise<unknown>;
}

export type ToolRegistry = readonly RegisteredTool[];

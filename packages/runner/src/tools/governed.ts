import type { z } from "zod";
import type { ActionGateway, ActionPermit, ActionScope, ProviderToolResult } from "@ownbot/adapter-kit";
import {
  A2UI_TOOLS, HTML_RENDER_TOOL, isRichUiTool,
  type ActionIntent,
  type AuditTarget,
  ASK_USER_TOOL,
  REPORT_ROUTINE_OUTCOME_TOOL,
  TASK_TOOLS,
  REQUEST_SECRET_TOOL,
  FORGET_SECRET_TOOL,
  ASK_UI_TOOL,
  ATTACH_FILES_TOOL,
  AuditTargetSchema,
  CHANNEL_HANDOFF_TOOLS,
  SANDBOX_TOOLS,
  type CliInputResult,
  CHANNEL_TOOLS,
  DesktopResultSchema,
  type UserComputerFrame,
  BOT_MEMORY_TOOLS,
  INTERRUPT_AGENT_TOOL,
  LIST_BOT_PEERS_TOOL,
  MESSAGING_MEMORY_TOOLS,
  RECALL_MEMORY_TOOL,
  SEND_BOT_MESSAGE_TOOL,
  TOOL_DESCRIBE,
  type InitiatorKind,
  isConnectorToolName,
  isSecretKeyName,
  type Policy,
  redactCliOutput,
  type RunLease,
  type ToolPolicyMode,
  TOOL_RESULT_MAX_BYTES,
  AGENT_RELAY_RESPONSE_MAX_BYTES,
  USER_COMPUTER_TOOLS, USER_COMPUTER_SCREENSHOT_TOOL, isUserComputerScreenAction,
  type ToolCallErrorCode,
  storedCallTarget,
} from "@ownbot/contracts";
import { canonicalJson } from "@ownbot/core";
import { type Db, type DbTransaction, RunLeaseLostError, RunStopRequestedError, recordEffect, transitionEffect, withRunLease } from "@ownbot/db";
import { ActionRefusedError } from "../gateway/gateway.ts";
import type { RemoteDataKind } from "../env.ts";
import { logEvent } from "../logging/logger.ts";
import { argumentsFingerprint } from "./fingerprint.ts";
import { isQuestionPending, type QuestionPending } from "./builtin/ask-user.ts";
import { createRunToolContext, type RunToolContext } from "./run-context.ts";
import { LIST_SKILLS_TOOL, READ_SKILL_TOOL, READ_SKILL_FILE_TOOL, SKILL_WRITE_TOOLS, type ProviderNativeToolMode, type SkillApprovalPreview } from "@ownbot/contracts";
import type { EnabledSkill } from "@ownbot/db";
import { visibleToolNames } from "./visibility.ts";
import type { CommandActivity } from "./activity.ts";
import type { PreparedToolAction, ToolEffect, ToolPreparationContext, ToolSurface } from "./types.ts";
import { type RegisteredTool, ToolCallError, type ToolCallContext, ToolRefusedError, type ToolRegistry, toolRegistry, htmlRender, uiClose, uiShow, uiUpdate } from "./registry.ts";
import { HISTORY_TOOLS } from "./builtin/history.ts";
import { offersRemoteTool } from "./remote-tools.ts";
import { READ_TOOL_RESULT_TOOL, ToolResultRecovery } from "./tool-result-recovery.ts";

export type { ComposioOperation, ConnectorTools, McpConnectionTest, ToolRegistry } from "./registry.ts";
export { isQuestionPending, QuestionPending } from "./builtin/ask-user.ts";
export { ToolCallError, createComposioToolListing, logComposioFailure, createMcpConnectionTest, createToolRegistry, createToolSources } from "./registry.ts";

/**
 * Collaboration tools need a durable run lease. Group assignments use group tools for coordination.
 */
// `channelTask` undefined: the registry was already chosen for the run (runTools), so it is kept.
const PRIVATE_MESSAGING_TOOLS = [SEND_BOT_MESSAGE_TOOL, LIST_BOT_PEERS_TOOL, INTERRUPT_AGENT_TOOL];
const RENAME_THREAD_TOOL = "rename_thread";
type RuntimeToolContext = {
  initiator: InitiatorKind;
  userComputer?: ToolCallContext["userComputer"];
  hasLease?: boolean;
  channelTask?: boolean;
  taskThread?: boolean;
  personalTask?: boolean;
  messagingTurn?: boolean;
  cli?: boolean;
  nativeTools?: ProviderNativeToolMode;
  richUi?: boolean;
  remote?: boolean;
  fixtureFileWrites?: boolean | undefined;
};

function runtimeRegistry(registry: ToolRegistry, { initiator, hasLease, channelTask, taskThread, personalTask, messagingTurn, cli, nativeTools, fixtureFileWrites, richUi, remote, userComputer }: RuntimeToolContext): ToolRegistry {
  const surface: ToolSurface = taskThread ? "task" : channelTask ? "group" : initiator === "routine" ? "routine" : "chat";
  const leased = [ATTACH_FILES_TOOL, ...PRIVATE_MESSAGING_TOOLS, ...CHANNEL_TOOLS, ...CHANNEL_HANDOFF_TOOLS];
  const visual = richUi && !channelTask && !messagingTurn;
  const outside: readonly string[] = [
    ...(visual && (cli || remote) ? [] : A2UI_TOOLS),
    ...(visual && (cli || remote) ? [] : [HTML_RENDER_TOOL]),
    // A group request already runs in the background and posts its answer: a task it started would
    // have nowhere to report, its thread is hidden, and groups are managed from a bot's own chat.
    ...(channelTask === undefined ? [] : channelTask
      ? [...CHANNEL_HANDOFF_TOOLS, ...PRIVATE_MESSAGING_TOOLS, ...TASK_TOOLS, RENAME_THREAD_TOOL]
      : CHANNEL_TOOLS),
    // Group work reads its history with channel_history, and an outside sender must not read the
    // bot's private chats: both keep the history tools out of the catalog.
    ...(channelTask || messagingTurn ? HISTORY_TOOLS : []),
    ...(channelTask ? [RECALL_MEMORY_TOOL] : []),
    // An outside sender reaches only the binding's memories: the bot's own memories are private to
    // its owner.
    ...(messagingTurn ? BOT_MEMORY_TOOLS : MESSAGING_MEMORY_TOOLS),
    ...(messagingTurn ? [ATTACH_FILES_TOOL, ...SKILL_WRITE_TOOLS] : []),
    ...(messagingTurn ? TASK_TOOLS : personalTask === false ? TASK_TOOLS.slice(1) : []),
    ...(initiator === "routine" && !channelTask && !messagingTurn ? [] : [REPORT_ROUTINE_OUTCOME_TOOL]),
    // A CLI agent with its own tools uses them for these; OwnBot-only mode offers the OwnBot versions.
    ...(cli && nativeTools !== "ownbot_only" ? SANDBOX_TOOLS.filter((name) => !fixtureFileWrites || name !== "write_file") : []),
    ...(!cli && !remote ? [ASK_USER_TOOL, ASK_UI_TOOL] : []),
    ...(!cli ? [REQUEST_SECRET_TOOL] : []),
  ];
  return registry.filter(({ name, surfaces }) => {
    if (USER_COMPUTER_TOOLS.includes(name) && (!userComputer || remote || taskThread ||
      messagingTurn || initiator !== "person" || !hasLease)) return false;
    if ((!hasLease && leased.includes(name)) || outside.includes(name)) return false;
    // An unspecified channel context preserves the collaboration tools already selected for this run.
    return !surfaces || surfaces.includes(surface) || (!taskThread && channelTask === undefined && surfaces.includes("group"));
  })
    .map((entry) => surface === "task" && (entry.name === "task_update" || entry.name === "task_continue")
      ? { ...entry, exposure: "direct" as const } : entry)
    .map((entry) => (cli || remote) && (MESSAGING_MEMORY_TOOLS.includes(entry.name) ||
      (surface !== "group" && CHANNEL_TOOLS.includes(entry.name)))
      ? { ...entry, exposure: "deferred" as const }
      // A CLI loads pinned skills itself; a remote agent reads them with this tool.
      : remote && entry.name === READ_SKILL_TOOL ? { ...entry, exposure: "direct" as const } : entry);
}

/** Public entry into tool preparation; definitions remain behind the governed boundary. */
export function runTools(input: {
  base?: ToolRegistry | undefined;
  connectors: ToolRegistry;
  policy: Policy;
  initiator: InitiatorKind;
  mode?: ToolPolicyMode;
  userComputer?: ToolCallContext["userComputer"];
  hasLease?: boolean;
  /** The run answers a channel task (its thread is a channel execution thread). */
  channelTask?: boolean;
  /** Whether the thread belongs to a task, regardless of its state. */
  taskThread?: boolean;
  /** Whether task progress tools can act on an open task. */
  personalTask?: boolean;
  /** The run has a verified Slack or Teams origin. */
  messagingTurn?: boolean;
  /** The bot runs a CLI agent (a provider), not the API loop. */
  cli?: boolean;
  nativeTools?: ProviderNativeToolMode;
  /** Lists the rich UI tools; whether a call may run is decided per run (showUi, renderHtml). */
  richUi?: boolean;
  remote?: boolean;
  remoteData?: ReadonlySet<RemoteDataKind> | undefined;
  /** Fake CLI processes have no native workspace, so tests exercise the governed MCP file tool. */
  fixtureFileWrites?: boolean;
}): RunToolContext {
  const configured = input.base ?? toolRegistry;
  const base = input.remote ? configured.filter(({ name }) => offersRemoteTool(name, input.remoteData)) : configured;
  return createRunToolContext({
    ...input, includeCatalog: input.remote, deferConnectors: input.remote,
    base: runtimeRegistry(input.richUi ? [...base, uiShow, uiUpdate, uiClose, htmlRender] : base, input),
  });
}

/**
 * The tool calls of a run, each one through the gateway. This is the
 * only module that imports tools/registry.ts and the only one that makes a GovernedToolSet
 * (architecture test), so a tool the model calls never runs but through govern().
 */

/**
 * What a governed tool call returns when the policy says ask: nothing ran. A sentinel, not a
 * result: the tool loop stops on it (it never reaches the model), and it is neither logged nor
 * sent as a TOOL_CALL_RESULT.
 */
export class ApprovalPending {
  constructor(
    readonly toolCallId: string,
    readonly tool: string,
    readonly intent: ActionIntent,
    /** The action.decided row of the "ask" decision. */
    readonly auditId: string,
    /** Of the call's stored arguments (argumentsFingerprint): what the approval is about. */
    readonly argsFingerprint: string,
    /** A Composio tool's slug: `tool` may be a shortened one. */
    readonly originalToolName?: string,
    /** Set when the person does it themselves (a hand-off): why. */
    readonly handOffReason?: string,
    readonly skillPreview?: SkillApprovalPreview,
  ) {}
}

export function isApprovalPending(value: unknown): value is ApprovalPending {
  return value instanceof ApprovalPending;
}

/**
 * One tool the model may call. `execute` gets the input the model client parsed: it must be the
 * call's stored arguments; it resolves with the result or an ApprovalPending.
 */
export interface GovernedTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: z.ZodTypeAny;
  /** What the model is told about the input instead of `inputSchema`, which still checks it. */
  readonly jsonSchema?: Record<string, unknown>;
  execute(input: unknown, call: { toolCallId: string }): Promise<unknown>;
}

declare const governedToolSetBrand: unique symbol;

/** The result of a call as stored and sent: the output as JSON text, or a fixed text and why. */
export interface ToolOutcome {
  content: string;
  providerText?: string;
  error?: ToolCallErrorCode;
  image?: ProviderToolResult["image"];
}

/** A call a person approved, as the server stored it; never from the client. */
export interface ApprovedCall {
  toolCallId: string;
  tool: string;
  /** The stored arguments (JSON text), whose fingerprint was checked against the effect. */
  arguments: string;
  argsFingerprint: string;
  /** Its external_effects row, approved. */
  effectId: string;
  /** Its action.approved row. */
  approvedAuditId: string;
  /** What the person was asked about (the ask row's target); it must be what runs now. */
  approvedTarget: AuditTarget;
  answerQuestion?(pending: QuestionPending): Promise<CliInputResult>;
}

/** The CLI is still running, so its original call arguments are available from this run. */
type CliApprovedCall = Omit<ApprovedCall, "arguments"> & {
  offeredTool: string;
  answerQuestion(pending: QuestionPending): Promise<CliInputResult>;
};

/** The tools of one run, every call governed. Opaque: only governedTools makes one. */
export interface GovernedToolSet {
  readonly [governedToolSetBrand]: true;
  readonly tools: readonly GovernedTool[];
  /** Audits a call naming none of `tools` (decision source unknown_tool); nothing runs. */
  refuseUnknownTool(toolName: string, toolCallId: string): Promise<void>;
  /**
   * Runs a call a person approved, through the gateway with that approval (a deny still wins),
   * moving its effect approved -> executing -> completed | failed, or denied when it may not run.
   */
  runApproved(call: ApprovedCall | CliApprovedCall): Promise<ToolOutcome>;
  /** A call's result as a CLI or remote agent receives it (cliToolResult), keeping a shortened one for read_tool_result. */
  toolResult(tool: string, result: unknown): ToolOutcome;
}

/**
 * The ledger of the run's calls with side effects (external_effects): an allowed
 * "write" call is recorded before it runs, an approved call moves on from "approved"; a call whose
 * key (thread, run, tool call) is already recorded never runs again.
 */
export interface EffectLedger {
  /** Records an allowed call as executing; refuses a key recorded before (a replay or other arguments). */
  start(call: {
    toolCallId: string;
    tool: string;
    intent: ActionIntent;
    argsFingerprint: string;
    decidedAuditId: string;
  }): Promise<{ ok: true; effectId: string } | { ok: false; reason: "replayed" | "fingerprint_mismatch"; effectId?: string }>;
  /** approved -> executing, only with the approved arguments; false when the effect may not run. */
  resume(call: { effectId: string; argsFingerprint: string }): Promise<boolean>;
  /** Where a call ends: completed or failed once it ran (executing); denied when it may not run, approved or found so while executing. */
  end(effectId: string, to: "completed" | "failed" | "denied"): Promise<void>;
}

/** The effect ledger on external_effects, for the run's own thread. */
export function createDbEffectLedger(db: Db, scope: RunActionScope, lease?: RunLease): EffectLedger {
  const where = { userId: scope.userId, threadId: scope.threadId };
  const write = <T>(action: (target: Db | DbTransaction) => Promise<T>, allowStop = false) => lease ? withRunLease(db, lease, scope, action, { allowStop }) : action(db);
  return {
    async start(call) {
      const recorded = await write((target) => recordEffect(target, { ...where, botId: scope.botId, runId: scope.runId, ...call, status: "executing" }));
      if (recorded.status === "created") return { ok: true, effectId: recorded.effect.id };
      return recorded.status === "existing" && recorded.effect.tool === call.tool
        ? { ok: false, reason: "replayed", effectId: recorded.effect.id }
        : { ok: false, reason: "fingerprint_mismatch" };
    },
    async resume(call) {
      const moved = await write((target) => transitionEffect(target, { ...where, ...call, to: "executing", executedRunId: scope.runId }));
      return moved.ok;
    },
    async end(effectId, to) {
      await write((target) => transitionEffect(target, { ...where, effectId, from: to === "denied" ? ["approved", "executing"] : ["executing"], to }), true);
    },
  };
}

/** The run a tool set belongs to: a chat run always has its thread and run. */
export type RunActionScope = ActionScope & { threadId: string; runId: string };

export interface GovernedToolsOptions {
  userComputer?: ToolCallContext["userComputer"];
  taskThread?: boolean;
  canRequestSecret?: boolean;
  lease?: RunLease;
  cli?: boolean;
  nativeTools?: ProviderNativeToolMode;
  richUi?: boolean;
  remote?: boolean;
  remoteData?: ReadonlySet<RemoteDataKind> | undefined;
  messagingTurn?: boolean;
  skills?: readonly EnabledSkill[];
  fixtureFileWrites?: boolean;
  gateway: ActionGateway;
  scope: RunActionScope;
  db: Db;
  /**
   * The complete arguments of a call of the run, as the run stored them (JSON text): resolves once
   * the call's TOOL_CALL_END is durable, rejects when it never will be (the run stopped), or with
   * a ToolCallError when they could not all be stored (too large). A tool runs on these, never on
   * anything else.
   */
  storedArguments(toolCallId: string): Promise<string>;
  /** The clock tools read. Default: the system clock. */
  now?: () => Date;
  /** The tools known to the run. Default: the server's registry (tests pass a spied copy). */
  registry?: ToolRegistry;
  /** The names of the tools offered to the model (permittedToolNames). Default: all of the registry. */
  offered?: ReadonlySet<string>;
  /** Hears each call the policy asks about, once its "ask" row is committed; nothing ran. */
  onApprovalPending?(pending: ApprovalPending): void;
  /** Where calls with side effects are recorded. Default: external_effects on `db`. */
  effects?: EffectLedger;
  /** Stops the tools that are running. Default: never. */
  signal?: AbortSignal;
  /** Opens the live output of a command of call `toolCallId` (ToolCallContext.reportCommand). Default: none. */
  showUi?(toolCallId: string, input: unknown): ReturnType<NonNullable<ToolCallContext["showUi"]>>;
  updateUi?(toolCallId: string, input: unknown): ReturnType<NonNullable<ToolCallContext["updateUi"]>>;
  closeUi?(toolCallId: string, input: unknown): ReturnType<NonNullable<ToolCallContext["closeUi"]>>;
  renderHtml?(toolCallId: string, input: unknown): ReturnType<NonNullable<ToolCallContext["renderHtml"]>>;
  reportCommand?(toolCallId: string, options: { secrets: readonly string[]; waiting?: boolean }): Promise<CommandActivity>;
  waitForPerson?: ToolCallContext["waitForPerson"];
  resourceLane?: ToolCallContext["resourceLane"];
}

const invalidArguments = (): ToolCallError => new ToolCallError("invalid_arguments", "invalid arguments");

/** Audit target keys a tool's observedTarget adds: recorded with decisions, never part of what is approved. */
const OBSERVED_TARGET_KEYS: ReadonlySet<string> = new Set(["computerGeneration"]);

const withoutObserved = (target: AuditTarget): AuditTarget =>
  Object.fromEntries(Object.entries(target).filter(([key]) => !OBSERVED_TARGET_KEYS.has(key))) as AuditTarget;
/** Fixed: what a remote's schema says about the arguments is never repeated here. */
const CATALOG_INVALID_ARGUMENTS = `invalid arguments: call ${TOOL_DESCRIBE} to see the schema`;
const CATALOG_INVALID_CALL = 'invalid arguments: pass exactly {"id":"<tool ID>","arguments":{...}}, with id and arguments side by side';

/** `text` cut to at most `maxBytes` of UTF-8, at a code point boundary. */
export function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let bytes = 0;
  let end = 0;
  for (const char of text) {
    bytes += Buffer.byteLength(char, "utf8");
    if (bytes > maxBytes) break;
    end += char.length;
  }
  return text.slice(0, end);
}

/**
 * A tool's result as it is stored, sent and given to the model: its JSON text, cut to
 * TOOL_RESULT_MAX_BYTES (then marked "truncated").
 */
export function toolOutcome(result: unknown): ToolOutcome {
  const content = JSON.stringify(result) ?? "";
  const kept = truncateUtf8(content, TOOL_RESULT_MAX_BYTES);
  return kept.length === content.length ? { content } : { content: kept, error: "truncated" };
}

/** Fixed text and reason for a governed call that did not complete; never another error's message. */
export function toolFailure(error: unknown): ToolOutcome {
  if (error instanceof ToolCallError) return { content: error.message, error: error.code };
  return { content: "tool failed", error: "failed" };
}

export function safeCliJson(value: unknown): string {
  return JSON.stringify(value, (key, entry: unknown) => {
    if (isSecretKeyName(key)) return "[redacted]";
    if (typeof entry === "string") return redactCliOutput(entry.replaceAll("\0", ""));
    if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      return Object.fromEntries(Object.entries(entry).map(([name, field]) => [redactCliOutput(name), field]));
    }
    return entry;
  }) ?? "null";
}

/** JSON text at most doubles when the provider relay encodes it again as an MCP string. */
const PROVIDER_TEXT_MAX_BYTES = Math.floor((AGENT_RELAY_RESPONSE_MAX_BYTES - 2048) / 2);
const truncatedMarker = (omitted: number) => `\n[Output truncated: ${omitted} bytes omitted]\n`;

/** The last `maxBytes` or fewer of `text` in UTF-8, starting at a code point boundary. */
function tailUtf8(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, "utf8");
  let start = Math.max(0, bytes.length - maxBytes);
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++;
  return bytes.subarray(start).toString("utf8");
}

/** `content` within `maxBytes`: its head and its tail, where errors usually are, around a marker (as Codex does). */
function visibleExcerpt(content: string, maxBytes: number): string {
  const total = Buffer.byteLength(content);
  if (total <= maxBytes) return content;
  // The marker for `total` is at least as long as the one for the bytes actually omitted.
  const room = Math.max(0, maxBytes - Buffer.byteLength(truncatedMarker(total)));
  const head = truncateUtf8(content, Math.ceil(room / 2));
  const tail = tailUtf8(content, Math.floor(room / 2));
  return head + truncatedMarker(total - Buffer.byteLength(head) - Buffer.byteLength(tail)) + tail;
}

/** Keeps an oversized result for read_tool_result; returns the notice that leads its shortened copies. */
type KeepShortened = (content: string) => string | undefined;

function cliJsonOutcome(result: unknown, error?: ToolCallErrorCode, keep?: KeepShortened): ToolOutcome {
  const content = safeCliJson(result);
  if (Buffer.byteLength(content) <= TOOL_RESULT_MAX_BYTES) return { content, ...(error ? { error } : {}) };
  // Chat and history keep a visible head. The provider gets the whole result up to the relay limit:
  // its harness bounds a large result or saves it to a file the agent can read. A kept result leads
  // each shortened copy with the notice, so the agent can read the rest page by page.
  const notice = keep?.(content);
  const head = (maxBytes: number) => Buffer.byteLength(content) <= maxBytes || !notice
    ? visibleExcerpt(content, maxBytes)
    : `${notice}\n${visibleExcerpt(content, maxBytes - Buffer.byteLength(notice) - 1)}`;
  return {
    content: head(TOOL_RESULT_MAX_BYTES),
    providerText: head(PROVIDER_TEXT_MAX_BYTES),
    error: error ?? "truncated",
  };
}

/** CLI transports receive images separately from the text that goes into chat and run history. */
export function cliToolResult(tool: string, result: unknown, keep?: KeepShortened): ToolOutcome {
  if (tool === READ_SKILL_TOOL || tool === LIST_SKILLS_TOOL || tool === READ_SKILL_FILE_TOOL) {
    const text = safeCliJson(result).replaceAll("<", "\\u003c");
    if (Buffer.byteLength(text) <= TOOL_RESULT_MAX_BYTES) return { content: text };
    return { content: "The skill result exceeds the chat display limit.", providerText: text };
  }
  if (tool === "computer_observe" && result && typeof result === "object") {
    const { resourceNote, ...payload } = result as { resourceNote?: unknown };
    const screen = DesktopResultSchema.safeParse(payload);
    if (screen.success && "image" in screen.data) {
      const { image: data, mimeType, width, height } = screen.data;
      const note = typeof resourceNote === "string" ? `\n${redactCliOutput(resourceNote).slice(0, 1024)}` : "";
      return { content: `Desktop screenshot (${width} × ${height} pixels).${note}`, image: { data, mimeType } };
    }
  }
  // A screen action called with observe: "screenshot" returns the same image after its own fields.
  if ((tool === USER_COMPUTER_SCREENSHOT_TOOL || isUserComputerScreenAction(tool)) && result && typeof result === "object" && "image" in result && typeof result.image === "string") {
    const { image: data, ...details } = result as { image: string } &
      Pick<Extract<UserComputerFrame, { type: "screen.image" }>, "width" | "height" | "screenWidth" | "screenHeight" | "region">;
    const { width, height, screenWidth, screenHeight, region } = details;
    let providerText = `Screenshot ${width} × ${height} pixels from a ${screenWidth} × ${screenHeight} screen. Use these full-screenshot pixel coordinates for input.`;
    if (region) {
      const { bounds, fullWidth, fullHeight } = region;
      providerText = `Region screenshot ${width} × ${height} pixels. The crop covers ${bounds.width} × ${bounds.height} pixels at (${bounds.x}, ${bounds.y}) in the latest ${fullWidth} × ${fullHeight} full screenshot. For crop pixel (u, v), send full-screenshot coordinates x = ${bounds.x} + floor(u * ${bounds.width} / ${width}), y = ${bounds.y} + floor(v * ${bounds.height} / ${height}).`;
    }
    return {
      ...cliJsonOutcome(details),
      providerText,
      image: { data, mimeType: "image/png" },
    };
  }
  if (isRichUiTool(tool) && result && typeof result === "object" && "retriesLeft" in result) {
    return cliJsonOutcome(result, "invalid_arguments");
  }
  const domainError = result && typeof result === "object" && "error" in result && typeof result.error === "string" &&
    result.error !== "in_use";
  return cliJsonOutcome(result, domainError ? "failed" : undefined, tool === READ_TOOL_RESULT_TOOL ? undefined : keep);
}

export function cliToolFailure(error: unknown): ToolOutcome {
  const failure = toolFailure(error);
  return cliJsonOutcome({ error: failure.content }, failure.error);
}

export function cliQuestionToolResult(tool: string, { prompt }: QuestionPending, result: CliInputResult): ToolOutcome {
  if ("secretPrompt" in prompt) {
    const status = result.status === "saved" || result.status === "expired" ? result.status : "skipped";
    return cliToolResult(tool, { status, name: prompt.secretPrompt.name });
  }
  const outcome = cliToolResult(tool, result);
  // Select keys are identifiers supplied with the card. Their values were checked against its options.
  if ("values" in result) return { ...outcome, providerText: JSON.stringify(result) };
  if (!("question" in prompt) || !("answers" in result)) return outcome;
  const privateIds = new Set(prompt.question.filter(({ isSecret }) => isSecret).map(({ id }) => id));
  if (privateIds.size === 0) return outcome;
  const answers = result.answers.map((entry) => privateIds.has(entry.questionId) ? { ...entry, answer: "••••••" } : entry);
  return { ...cliToolResult(tool, { ...result, answers }), providerText: outcome.providerText ?? outcome.content };
}

function sameJson(a: unknown, b: unknown): boolean {
  try {
    return canonicalJson(a) === canonicalJson(b);
  } catch {
    return false;
  }
}

/**
 * Whether "Always allow" may name `name` as a whole: a tool of the registry (default: the server's)
 * that does not reach out to the network. A rule with no host on a fetch tool would open every host
 * at once. Fetch tools require host-scoped rules.
 */
export function canAlwaysAllowTool(name: string, registry: ToolRegistry = toolRegistry): boolean {
  return isRichUiTool(name) || registry.some((entry) => entry.name === name && entry.intent !== "fetch" && name !== FORGET_SECRET_TOOL);
}

/**
 * The names of the registry's tools (default: the server's) the policy allows or asks about: the
 * only ones the model is offered. A denied tool is never offered; each call is still decided by
 * the gateway when it comes.
 */
export function permittedToolNames(
  policy: Policy,
  initiator: InitiatorKind,
  registry: ToolRegistry = toolRegistry,
): ReadonlySet<string> {
  return visibleToolNames(policy, initiator, registry.filter(({ name }) => !MESSAGING_MEMORY_TOOLS.includes(name) &&
    (initiator === "routine" || name !== REPORT_ROUTINE_OUTCOME_TOOL)));
}

export function governedTools(options: GovernedToolsOptions): GovernedToolSet {
  const { gateway, scope } = options;
  // The run already chose its collaboration tools in runTools for its channel context.
  const registry = runtimeRegistry(options.registry ?? toolRegistry, {
    ...options, initiator: scope.initiator, hasLease: !!options.lease,
  });
  const effects = options.effects ?? createDbEffectLedger(options.db, scope, options.lease);
  const logFailure = (tool: string, toolCallId: string, error: unknown): void =>
    logEvent({
      event: "tool.failed",
      threadId: scope.threadId,
      runId: scope.runId,
      tool,
      toolCallId,
      errorName: error instanceof Error ? error.name : typeof error,
    });
  const context = {
    db: options.db,
    userId: scope.userId,
    threadId: scope.threadId,
    botId: scope.botId,
    runId: scope.runId,
    skills: options.skills,
    userComputer: options.userComputer,
    ...(options.remote && !options.remoteData?.has("memory") ? { omitSiteMemories: true as const } : {}),
    now: options.now ?? (() => new Date()),
    redeem: gateway.redeem.bind(gateway),
  };
  const signal = options.signal ?? new AbortController().signal;
  // One store per run execution: a resumed run or another run starts empty.
  const shortened = new ToolResultRecovery();
  // A remote agent reads the chat copy (TOOL_RESULT_MAX_BYTES); a CLI gets the provider copy, which
  // is shortened only past the relay limit.
  const keep: KeepShortened = (content) =>
    options.remote || Buffer.byteLength(content) > PROVIDER_TEXT_MAX_BYTES ? shortened.keep(content) : undefined;
  const toolResult = (tool: string, result: unknown): ToolOutcome => cliToolResult(tool, result, keep);
  const preparationContext = (toolCallId: string): ToolPreparationContext => ({
    ...context, signal,
    async readWorkspace(path, read) {
      const outcome = await gateway.govern(scope, {
        tool: "read_file", intent: "read", toolCallId, target: { path }, args: { path },
        execute: (_args, permit) => read(permit),
      });
      if (outcome.status !== "completed") throw new ToolCallError("refused", "The workspace read requires permission.");
      return outcome.result;
    },
  });

  /** The context of one running call. */
  const { reportCommand } = options;
  const callContext = (toolCallId: string, effect?: ToolEffect): ToolCallContext => ({
    ...context,
    toolCallId,
    canRequestSecret: options.canRequestSecret ?? false,
    initiator: scope.initiator,
    resourceLane: options.resourceLane,
    signal,
    ...(effect ? { effect } : {}),
    ...(options.showUi ? { showUi: (input: unknown) => options.showUi!(toolCallId, input) } : {}),
    ...(options.updateUi ? { updateUi: (input: unknown) => options.updateUi!(toolCallId, input) } : {}),
    ...(options.closeUi ? { closeUi: (input: unknown) => options.closeUi!(toolCallId, input) } : {}),
    ...(options.renderHtml ? { renderHtml: (input: unknown) => options.renderHtml!(toolCallId, input) } : {}),
    ...(reportCommand ? { reportCommand: (report: { secrets: readonly string[]; waiting?: boolean }) => reportCommand(toolCallId, report) } : {}),
    waitForPerson: options.waitForPerson,
    readToolResult: (input) => shortened.read(input),
  });
  const failed =(tool: string): ToolCallError => new ToolCallError("failed", `tool ${tool} failed`);

  /** Runs an effect, recording how it ended; an error is rethrown as is. */
  const toolEffect = (id: string, argsFingerprint: string): ToolEffect => ({
    id, argsFingerprint, ...(options.lease ? { lease: options.lease } : {}),
  });
  const runEffect = async (entry: RegisteredTool, effect: ToolEffect, run: () => Promise<unknown>): Promise<unknown> => {
    let result: unknown;
    try {
      result = await run();
    } catch (error) {
      const receipt = await entry.recoverCommitted?.(context, effect);
      if (receipt !== undefined) return receipt;
      await effects.end(effect.id, error instanceof ToolRefusedError ? "denied" : "failed");
      throw error;
    }
    await effects.end(effect.id, "completed");
    return result;
  };

  /** The stored arguments as the tool's input: parsed and checked against its schema. */
  const parseArguments = (entry: RegisteredTool, text: string, refusal = "invalid arguments", explainBuiltin = false, approved = false): { stored: unknown; args: unknown } => {
    let stored: unknown;
    try {
      stored = JSON.parse(text);
    } catch {
      throw new ToolCallError("invalid_arguments", refusal);
    }
    const parsed = entry.inputSchema.safeParse(stored);
    if (!parsed.success) {
      const legacy = approved ? entry.legacyApprovedInputSchema?.safeParse(stored) : undefined;
      if (legacy?.success) return { stored, args: legacy.data };
      // Only the host's schemas supply corrective messages. Connector validators may echo secrets.
      const detail = explainBuiltin && !entry.connector ? parsed.error.issues.map(({ path, message }) => path.length ? `${path.join(".")}: ${message}` : message).join("; ") : "";
      throw new ToolCallError("invalid_arguments", detail ? `invalid arguments: ${detail.slice(0, 1000)}` : refusal);
    }
    return { stored, args: parsed.data };
  };

  // A tool not offered is absent from `tools`: a call naming it is an unknown tool, refused and
  // audited. `registry` still resolves the calls a person approved.
  const offeredEntries = registry.filter((entry) => options.offered?.has(entry.name) ?? true);
  const tools = offeredEntries.map(
    (offeredEntry): GovernedTool => ({
      name: offeredEntry.name,
      description: offeredEntry.description,
      inputSchema: offeredEntry.inputSchema,
      ...(offeredEntry.jsonSchema ? { jsonSchema: offeredEntry.jsonSchema } : {}),
      async execute(input, { toolCallId }) {
        let storedText: string;
        try {
          storedText = await options.storedArguments(toolCallId);
        } catch (error) {
          // Arguments too large to store were never complete: refused as such.
          if (error instanceof ToolCallError) throw error;
          logFailure(offeredEntry.name, toolCallId, error);
          throw failed(offeredEntry.name);
        }
        const offeredCall = parseArguments(offeredEntry, storedText, offeredEntry.resolveCall ? CATALOG_INVALID_CALL : undefined);
        // A provider may hand over other input than the arguments it streamed (one replaces
        // unparsable arguments with {}): the stored arguments are what the user sees and what an
        // approval is about, so any difference refuses the call.
        if (!sameJson(offeredCall.stored, input)) throw invalidArguments();
        // From here a catalog call is the tool it names: everything below decides, audits, asks and
        // records that tool, on the arguments checked against that tool's own schema.
        let entry = offeredEntry;
        let text = storedText;
        if (offeredEntry.resolveCall) {
          try {
            entry = offeredEntry.resolveCall(offeredCall.args);
          } catch (error) {
            if (error instanceof ToolCallError && error.code === "unknown_tool") {
              await refuseUnknownTool(offeredEntry.name, toolCallId);
            }
            throw error;
          }
          text = storedCallTarget({ name: offeredEntry.name, arguments: storedText }).arguments;
        }
        const { args } = parseArguments(entry, text, offeredEntry.resolveCall ? CATALOG_INVALID_ARGUMENTS : undefined, !!offeredEntry.resolveCall);
        // The stored text parsed, so it has a fingerprint.
        const fingerprint = argumentsFingerprint(text)!;
        let outcome;
        let prepared: PreparedToolAction | undefined;
        try {
          const observed = await entry.observedTarget?.(context);
          const execute = (governed: unknown, permit: ActionPermit, effect?: ToolEffect) => prepared
            ? prepared.execute(permit, callContext(toolCallId, effect))
            : entry.execute(governed, permit, callContext(toolCallId, effect));
          outcome = await gateway.govern(scope, {
            tool: entry.name,
            intent: entry.intent,
            toolCallId,
            target: { ...entry.describe(args, context), ...observed },
            ...(entry.prepare ? { prepareTarget: async () => {
              prepared = await entry.prepare!(args, preparationContext(toolCallId));
              return { ...prepared.target, ...observed };
            } } : {}),
            args,
            ...(entry.commandLine ? { command: entry.commandLine(args) } : {}),
            execute: async (governed, permit: ActionPermit) => {
              if (!entry.recordsEffect) return execute(governed, permit);
              const started = await effects.start({
                toolCallId,
                tool: entry.name,
                intent: entry.intent,
                argsFingerprint: fingerprint,
                decidedAuditId: permit.auditId,
              });
              // The same call again: whatever happened the first time, it never runs twice.
              if (!started.ok) {
                if (started.reason === "replayed" && started.effectId) {
                  const receipt = await entry.recoverCommitted?.(context, toolEffect(started.effectId, fingerprint));
                  if (receipt !== undefined) return receipt;
                }
                throw started.reason === "replayed"
                  ? new ToolCallError("refused", `tool ${entry.name} already ran for this call`)
                  : invalidArguments();
              }
              const effect = toolEffect(started.effectId, fingerprint);
              return runEffect(entry, effect, () => execute(governed, permit, effect));
            },
          });
        } catch (error) {
          if (error instanceof RunLeaseLostError || error instanceof RunStopRequestedError) throw error;
          if (error instanceof ActionRefusedError) throw new ToolCallError("refused", error.message);
          if (error instanceof ToolCallError) throw error;
          logFailure(entry.name, toolCallId, error);
          throw failed(entry.name);
        }
        if (outcome.status === "approval_required" || outcome.status === "hand_off_required") {
          const pending = new ApprovalPending(toolCallId, entry.name, entry.intent, outcome.auditId, fingerprint, entry.connector?.shortensNames ? entry.connector.remoteName : undefined, outcome.status === "hand_off_required" ? outcome.reason : undefined, prepared?.skillPreview);
          options.onApprovalPending?.(pending);
          return pending;
        }
        return outcome.result;
      },
    }),
  );

  const refuseUnknownTool = async (toolName: string, toolCallId: string): Promise<void> => {
    await gateway.refuseUnknownTool(scope, { tool: toolName, toolCallId });
  };

  const runApproved: GovernedToolSet["runApproved"] = async (call) => {
    const entry = registry.find((candidate) => candidate.name === call.tool);
    let ran = false;
    /** The approved action no longer exists as it was asked about: audited, and nothing runs. */
    const noLongerAvailable = async (): Promise<ToolCallError> => {
      await gateway.refuseUnknownTool(scope, { tool: call.tool, toolCallId: call.toolCallId });
      return new ToolCallError("refused", `tool ${call.tool} is no longer available`);
    };
    try {
      // A person's approval never outlives what it was about: a connector tool is here only while its
      // server or connection is usable, granted to this bot, allows the tool and answers.
      if (!entry && (options.remote || isConnectorToolName(call.tool) || USER_COMPUTER_TOOLS.includes(call.tool))) throw await noLongerAvailable();
      if (!entry) throw new ToolCallError("unknown_tool", "unknown tool");
      let text: string;
      if ("offeredTool" in call) {
        const target = storedCallTarget({ name: call.offeredTool, arguments: await options.storedArguments(call.toolCallId) });
        if (target.name !== call.tool) throw invalidArguments();
        text = target.arguments;
      } else {
        text = call.arguments;
      }
      const { args } = parseArguments(entry, text, undefined, false, true);
      if (argumentsFingerprint(text) !== call.argsFingerprint) throw invalidArguments();
      let prepared: PreparedToolAction | undefined;
      const target = entry.describe(args, context);
      const matchesApproval = (proposed: AuditTarget) => sameJson(AuditTargetSchema.parse(proposed), withoutObserved(call.approvedTarget));
      // A connector tool's target holds its server's or connection's revision: a changed one asks again.
      // Observed facts (the computer generation) were never what the person approved: not compared.
      if (!entry.prepare && !matchesApproval(target)) throw await noLongerAvailable();
      const observed = await entry.observedTarget?.(context);
      const outcome = await gateway.govern(scope, {
        tool: entry.name,
        intent: entry.intent,
        toolCallId: call.toolCallId,
        target: { ...target, ...observed },
        ...(entry.prepare ? { prepareTarget: async () => {
          prepared = await entry.prepare!(args, preparationContext(call.toolCallId));
          if (!matchesApproval(prepared.target)) throw new ToolCallError("refused", "The proposal changed after approval. Submit it again.");
          return { ...prepared.target, ...observed };
        } } : {}),
        args,
        approval: { auditId: call.approvedAuditId },
        ...(entry.commandLine ? { command: entry.commandLine(args) } : {}),
        execute: async (governed, permit: ActionPermit) => {
          const effect = toolEffect(call.effectId, call.argsFingerprint);
          if (!(await effects.resume({ effectId: call.effectId, argsFingerprint: call.argsFingerprint }))) {
            const receipt = await entry.recoverCommitted?.(context, effect);
            if (receipt !== undefined) return receipt;
            throw new ToolCallError("refused", `tool ${entry.name} already ran for this call`);
          }
          ran = true;
          const execution = callContext(call.toolCallId, effect);
          return runEffect(entry, effect, () => prepared ? prepared.execute(permit, execution) : entry.execute(governed, permit, execution));
        },
      });
      // An approval turns the policy's "ask" into "allow": the gateway never asks again here.
      if (outcome.status === "approval_required") throw failed(entry.name);
      // A hand-off decided since the approval (a new rule, the reviewer): the person does it.
      if (outcome.status === "hand_off_required") throw new ToolCallError("refused", `This is for the person to do: ${outcome.reason}`);
      if (isQuestionPending(outcome.result) && call.answerQuestion) {
        return cliQuestionToolResult(entry.name, outcome.result, await call.answerQuestion(outcome.result));
      }
      if ("offeredTool" in call || options.remote) {
        return toolResult(entry.name, outcome.result);
      }
      return toolOutcome(outcome.result);
    } catch (error) {
      if (error instanceof RunLeaseLostError || error instanceof RunStopRequestedError) throw error;
      // Approved but never run: its effect ends denied. One that ran has ended (completed or
      // failed); one no longer approved stays as it is (the compare-and-set misses).
      if (!ran) await effects.end(call.effectId, "denied");
      const failure = "offeredTool" in call || options.remote ? cliToolFailure : toolFailure;
      if (error instanceof ActionRefusedError) return failure(new ToolCallError("refused", error.message));
      if (!(error instanceof ToolCallError)) logFailure(call.tool, call.toolCallId, error);
      return failure(error);
    }
  };

  return { tools, refuseUnknownTool, runApproved, toolResult } as unknown as GovernedToolSet;
}

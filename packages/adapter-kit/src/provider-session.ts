import { ContextCompactedSchema, ContextUsageSchema, planFromEntries, type PlanActivity, type ProviderRetry, type ProviderUsageQuotaReached, type CliQuestionResult, type InterruptQuestions, type ContextCompacted, type ContextUsage, type ThinkingLevel } from "@ownbot/contracts";
import { setTimeout as delay } from "node:timers/promises";

export const PROVIDER_PERMISSION_MAX_BYTES = 1024 * 1024;
export const PROVIDER_PERMISSION_REFUSALS = {
  too_long: "This permission request exceeds 1 MiB. Split the command or file write into smaller steps.",
  denied_by_person: "The person denied permission for this action.",
  blocked_by_rule: "A host policy rule refused this action.",
  unknown_tool: "This tool or permission request is unavailable.",
  approval_expired: "The approval request expired. Ask again if the action is still needed.",
} as const;

export type ProviderPermissionRefusal = keyof typeof PROVIDER_PERMISSION_REFUSALS;

export const CLI_HAND_OFF_DONE = "The person did this themselves. Do not repeat this action.";
export const CLI_APPROVAL_WAIT_SECONDS = 10 * 60;

/**
 * The provider CLI of a run: one protocol-family adapter (Claude SDK, Codex
 * app-server, ACP, Pi RPC, Muse) drives it and reports what it does as ProviderEvents; the runner
 * maps them to AG-UI frames and governs every permission request.
 */

/** A native tool of the CLI asks to run (Bash, Edit, ...): answered allow/deny by govern(). */
export interface ProviderPermission {
  requestId: string;
  tool: string;
  input: unknown;
  /** Working directory reported by the CLI hook when it can differ from the workspace root. */
  cwd?: string;
  /** For mapped permissions, the original tool name or null when the provider supplied none. */
  providerTool?: string | null;
  /** The provider's tool identity when it also sends activity for this step. */
  activityId?: string;
  /** The provider will report the native tool's result after an allow decision. */
  reportsResult?: true;
}

export interface ProviderUsage {
  model: string;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
}

export class ProviderTurnError extends Error {
  constructor(readonly cause: "limit" | "rateLimit" | "signIn" | "model" | "unavailable" | ProviderUsageQuotaReached, message: string) {
    super(message);
    this.name = "ProviderTurnError";
  }
}

export type ProviderEvent =
  | ({ type: "retrying" } & ProviderRetry)
  | { type: "text"; delta: string; itemId?: string }
  | { type: "text-end"; itemId: string }
  | { type: "reasoning"; delta: string }
  | { type: "tool-arguments"; callKey: string; tool: string; delta: string; discarded?: true }
  | { type: "reasoning-start" | "reasoning-end" }
  | { type: "permission"; request: ProviderPermission }
  | { type: "question"; questions: InterruptQuestions; signal: AbortSignal; respond(result: CliQuestionResult | undefined): void }
  | { type: "tool-result"; requestId: string; content: string; failed: boolean }
  | { type: "activity"; id: string; tool: string; input?: unknown; phase: "started" | "completed" | "failed" | "blocked"; output?: unknown }
  | { type: "session"; sessionId: string }
  /** The provider's whole plan or todo list, replacing the previous one (contracts plan.ts). */
  | { type: "plan"; plan: PlanActivity }
  | { type: "usage"; usage: ProviderUsage }
  | ({ type: "context_usage" } & ContextUsage)
  | ({ type: "compacted" } & ContextCompacted)
  | { type: "done" };

/** A plan event from a provider's list of entries, as its own fields name them; undefined when no entry is usable. */
export function providerPlan(entries: unknown, title: string, status: string): Extract<ProviderEvent, { type: "plan" }> | undefined {
  if (!Array.isArray(entries)) return undefined;
  const plan = planFromEntries(entries.map((entry: unknown) => {
    const fields = typeof entry === "object" && entry !== null ? entry as Record<string, unknown> : {};
    return { title: fields[title], status: fields[status] };
  }));
  return plan ? { type: "plan", plan } : undefined;
}

export function contextUsage(usedTokens: unknown, contextWindow: unknown): Extract<ProviderEvent, { type: "context_usage" }> | undefined {
  const parsed = ContextUsageSchema.safeParse({ usedTokens, contextWindow });
  if (parsed.success) return { type: "context_usage", ...parsed.data };
}

export function contextCompacted(trigger: unknown, beforeTokens?: unknown, afterTokens?: unknown): Extract<ProviderEvent, { type: "compacted" }> {
  const count = ContextCompactedSchema.shape.beforeTokens;
  const before = count.safeParse(beforeTokens).data;
  const after = count.safeParse(afterTokens).data;
  return {
    type: "compacted",
    trigger: trigger === "manual" || trigger === "auto" ? trigger : "unknown",
    ...(before === undefined ? {} : { beforeTokens: before }),
    ...(after === undefined ? {} : { afterTokens: after }),
  };
}

export async function readContextUsage<T>(request: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  const timer = new AbortController();
  try {
    return await Promise.race([request, delay(1_000, undefined, { signal: AbortSignal.any([signal, timer.signal]), ref: false })]);
  } catch {
    return undefined;
  } finally {
    timer.abort();
  }
}

export interface ProviderSession {
  /** Available before the first prompt when a provider allocates its session during start. */
  readonly sessionId?: string;
  turn(input: { text: string; signal: AbortSignal }): AsyncIterable<ProviderEvent>;
  compact?(signal: AbortSignal): AsyncIterable<ProviderEvent>;
  answerPermission(requestId: string, allowed: boolean, denialMessage?: string): Promise<void>;
  /**
   * Gives the running turn one more user message, read at its next step.
   * False when no turn runs or the CLI refused it: the message then waits for a turn of its own.
   * Absent for a protocol with no steer request (ACP): every message waits.
   */
  steer?(text: string): Promise<boolean>;
  close(): Promise<void>;
}

/** The saved native session was removed or is no longer readable by this provider. */
export class CliSessionMissingError extends Error {}

/** The CLI of the run, started in the bot's sandbox: raw stdio, as the agent channel carries it. */
export interface ProviderProcess {
  stdout: AsyncIterable<Uint8Array>;
  /** Drained by the launcher; adapters only read it for diagnostics that never leave the worker. */
  stderr: AsyncIterable<Uint8Array>;
  write(data: Uint8Array | string): Promise<void>;
  end(): Promise<void>;
  /** Resolves with the exit code once the process is gone (null: killed or lost). */
  exited: Promise<number | null>;
  kill(): void;
  /** Whether the sandbox found the provider’s configured sign-in file at launch. */
  hasSignInFile?: Promise<boolean>;
  /** With launch option relay: where the CLI reaches OwnBot's MCP tools inside its computer. */
  relay?: { url: string; token: string };
}

/** Starts the bot's provider CLI with these arguments (appended to its launcher's own). */
export type ProviderLaunch = (args: string[], signal: AbortSignal, options?: { relay?: boolean }) => Promise<ProviderProcess>;

/** The OwnBot tools of the run, served to the CLI (MCP for most families, native tools for others). */
export interface ProviderToolResult {
  text: string;
  error: boolean;
  image?: { data: string; mimeType: "image/jpeg" | "image/png" };
}

export interface ProviderTools {
  list: ReadonlyArray<{ name: string; description: string; inputSchema: Record<string, unknown> }>;
  /** A provider announced a complete call before asking the host to execute it. */
  onToolStart?(id: string, name: string, args: Record<string, unknown>): void;
  call(name: string, args: Record<string, unknown> | undefined): Promise<ProviderToolResult>;
  /** The run's local MCP endpoint handler (bearer `token`), for families that dial MCP over HTTP. */
  mcp: { token: string; request(input: Request): Promise<Response> };
}

export interface ProviderStart {
  launch: ProviderLaunch;
  tools: ProviderTools;
  instructions?: string;
  /** The untrusted skill catalog for adapters that load enabled skills via read_skill. */
  skillInstructions?: string;
  /** Refreshed tool guidance for protocols that keep the original instructions on resume. */
  toolInstructions?: string;
  model?: string;
  sessionId?: string;
  /** A replacement session for context compaction is ready for its first prompt. */
  freshSession?: boolean;
  thinkingLevel?: ThinkingLevel;
  /** Slugs mounted in Claude's read-only plugin for this turn. */
  pluginSkillSlugs?: readonly string[];
  noTools?: boolean;
  nativeTools?: import("@ownbot/contracts").ProviderNativeToolMode;
  signal: AbortSignal;
}

export type ProviderSessionFactory = (start: ProviderStart) => Promise<ProviderSession>;

/** Provider settings adapters share with the supervisor (adapters depend on adapter-kit only). */
export {
  ACP_PROVIDER_ARGS, CODEX_CONFIG_FLAGS, RUN_AGENT_TOOL, OWNBOT_TOOL_NAMESPACES,
  MCP_TOOL_PREFIX, ownBotToolNamespace, isProviderMcpLoadFailure, PROVIDER_RUN_ERROR_MESSAGES, LIST_BOT_PEERS_TOOL, SEND_BOT_MESSAGE_TOOL, CLAUDE_SKILLS_PATH, CLAUDE_SKILL_PLUGIN_NAME,
  FETCH_URL_TOOL, WEB_SEARCH_TOOL, TOOL_SEARCH, TOOL_DESCRIBE, TOOL_CALL, providerWebTool, reportsProviderUsage, HTML_RENDER_ARGUMENT_MAX_BYTES,
  AGENT_RELAY_RESPONSE_MAX_BYTES, A2UI_TOOLS, UI_SHOW_TOOL, HTML_RENDER_TOOL, storedCallTarget,
} from "@ownbot/contracts";
export { ACP_REASONING_CATEGORIES, acpConfigAfterChange, acpReasoningValues, acpSelectOptions, acpThinkingLevel } from "@ownbot/contracts";
export type { OwnBotToolNamespace, ProviderId, ThinkingLevel } from "@ownbot/contracts";
export { providerCompaction } from "@ownbot/contracts";
export { CLAUDE_QUESTION_TOOL, CLAUDE_TODO_TOOL, InterruptQuestionsSchema, type InterruptQuestions, type CliQuestionResult } from "@ownbot/contracts";
export type { CompactionCapability } from "@ownbot/contracts";

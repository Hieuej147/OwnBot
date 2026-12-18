import type { ReasoningStreamPart } from "./reasoning.ts";
import type { InterruptOrigin } from "./interrupts.ts";
import type { ProviderStateSource } from "./message-content.ts";

/**
 * The internal event types legacy log rows were written with (lower.dot, before the log stored
 * AG-UI frames); readers skip rows of these types. Frozen: the events added since (message end,
 * tool calls) are never logged.
 */
export const INTERNAL_EVENT_TYPES = [
  "run.started",
  "thread.message.created",
  "thread.progress",
  "run.completed",
  "run.failed",
  "run.cancelled",
] as const;

export type InternalEventType = (typeof INTERNAL_EVENT_TYPES)[number];

export type InternalMessageRole = "user" | "assistant" | "system" | "tool";

export interface RunStartedPayload {
  threadId: string;
  runId: string;
}

export interface ThreadMessageCreatedPayload {
  threadId: string;
  runId: string;
  messageId: string;
  role: InternalMessageRole;
}

export interface ThreadProgressPayload {
  threadId: string;
  runId: string;
  messageId: string;
  delta: string;
}

export interface RunCompletedPayload {
  threadId: string;
  runId: string;
}

export interface RunFailedPayload {
  threadId: string;
  runId: string;
  message: string;
  /**
   * "provider" for a model provider error; "interrupted" for a run the server stopped (shutdown, or
   * the startup sweep found it still running); "timeout" for a run past its total or idle limit;
   * absent means "internal".
   */
  code?: "provider" | "internal" | "interrupted" | "timeout" | "sandbox_busy";
}

export interface RunCancelledPayload {
  threadId: string;
  runId: string;
  message?: string;
}

/** The message's text is complete (one step of the tool loop ended). */
export interface ThreadMessageEndedPayload {
  threadId: string;
  runId: string;
  messageId: string;
}

export interface ToolCallStartedPayload {
  threadId: string;
  runId: string;
  toolCallId: string;
  toolName: string;
  /** The assistant message holding the call; the call opens it when it has no text yet. */
  parentMessageId: string;
}

export interface ToolCallArgsPayload {
  threadId: string;
  runId: string;
  toolCallId: string;
  delta: string;
}

/** The call's arguments are complete. */
export interface ToolCallEndedPayload {
  threadId: string;
  runId: string;
  toolCallId: string;
}

/**
 * What the provider asked to get back with a call: `value` is opaque (the AI SDK
 * providerMetadata of the call, as JSON), `source` who may get it back. Never sent to a client.
 */
export interface ToolCallStatePayload {
  threadId: string;
  runId: string;
  toolCallId: string;
  value: string;
  source: ProviderStateSource;
}

/**
 * Why a tool call has no (whole) result to give (see the LLM client's ToolResultError);
 * "rejected": the person answered no to its approval, "cancelled": they dropped the approval
 * and "truncated": the result was cut to TOOL_RESULT_MAX_BYTES.
 */
export type ToolCallErrorCode =
  | "unknown_tool"
  | "invalid_arguments"
  | "refused"
  | "failed"
  | "rejected"
  | "cancelled"
  | "provider_permission_requested"
  | "truncated";

/** Largest arguments a tool call may have, in UTF-8 bytes; a longer call never runs. */
export const TOOL_ARGUMENTS_MAX_BYTES = 32 * 1024;
/** Largest tool result kept, in UTF-8 bytes; a longer one is cut and marked "truncated". */
export const TOOL_RESULT_MAX_BYTES = 64 * 1024;

export interface ToolCallResultPayload {
  threadId: string;
  runId: string;
  /** The tool message holding the result. */
  messageId: string;
  toolCallId: string;
  content: string;
  error?: ToolCallErrorCode;
}

/** An AG-UI 0.0.59 Interrupt as OwnBot sends it; its meaning and origin are in metadata.ownbot. */
export interface WireInterrupt {
  id: string;
  reason: string;
  message?: string;
  toolCallId?: string;
  responseSchema?: Record<string, unknown>;
  /** ISO 8601. */
  expiresAt?: string;
  metadata: { ownbot: InterruptOrigin };
}

/** The run stopped to wait for answers: it ends with RUN_FINISHED {outcome: interrupt}. */
export interface RunInterruptedPayload {
  threadId: string;
  runId: string;
  interrupts: WireInterrupt[];
}

export type InternalEvent =
  | { type: "reasoning"; payload: ReasoningStreamPart }
  | { type: "run.started"; payload: RunStartedPayload }
  | { type: "thread.message.created"; payload: ThreadMessageCreatedPayload }
  | { type: "thread.progress"; payload: ThreadProgressPayload }
  | { type: "thread.message.ended"; payload: ThreadMessageEndedPayload }
  | { type: "tool.call.started"; payload: ToolCallStartedPayload }
  | { type: "tool.call.args"; payload: ToolCallArgsPayload }
  | { type: "tool.call.ended"; payload: ToolCallEndedPayload }
  | { type: "tool.call.state"; payload: ToolCallStatePayload }
  | { type: "tool.call.result"; payload: ToolCallResultPayload }
  | { type: "run.completed"; payload: RunCompletedPayload }
  | { type: "run.interrupted"; payload: RunInterruptedPayload }
  | { type: "run.failed"; payload: RunFailedPayload }
  | { type: "run.cancelled"; payload: RunCancelledPayload };

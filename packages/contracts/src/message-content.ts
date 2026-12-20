import type { ProviderId } from "./providers.ts";

/**
 * What messages.content holds:
 * - user, system: `{text}`; a user message OwnBot wrote for the bot (its first-run welcome) also
 *   holds `setup: true`: the bot reads it, but it is never shown, searched, exported or a title;
 * - assistant: `{text, toolCalls?: StoredToolCall[]}` — the tool calls it made, in the AG-UI
 *   ToolCall shape;
 * - tool: `{toolCallId, content, error?, activity?}` — one tool result, the AG-UI ToolMessage without
 *   id and role (those are columns); `activity`: what the call showed while it ran (StoredActivity,
 *   from the run's ACTIVITY_* rows), shown only, never part of a transcript;
 * - reasoning: StoredReasoning (`{text, truncated, interrupted, startedAt, endedAt, spanId}`) is
 *   display-only and excluded from transcripts, search, export and titles.
 * Search and export read `content->>'text'`, so tool output stays out of both. Older rows may
 * hold a bare string or a plain `{text}` object.
 *
 * Provider state: an assistant message may also hold
 * `providerState: StoredProviderState[]` for its tool calls, a tool message for itself. It is
 * private: never part of an AG-UI message a client gets, only sent back to the source that gave it.
 *
 * Subagents: a message written inside a subagent, of any role (reasoning
 * too), also holds `subagent: {runId}` (it is never part of a transcript); the assistant message holding the tool
 * call that started subagents also holds `subagents: StoredSubagent[]`, so a reload nests them
 * under that call as the live client does.
 */

/** Where a subagent ran and how it ended, as SUBAGENT_STARTED / _FINISHED / _ERROR told. */
export const SUBAGENT_STATUSES = ["running", "completed", "suspended", "failed"] as const;
export type SubagentStatus = (typeof SUBAGENT_STATUSES)[number];

export interface StoredSubagent {
  subagentRunId: string;
  name: string;
  description?: string;
  result?: string;
  parentToolCallId: string;
  parentSubagentRunId?: string;
  status: SubagentStatus;
}

export interface StoredToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

/**
 * Who gave a provider state, so it only ever goes back there: a remote agent by its endpoint's
 * origin; the built-in runtime by its provider, the origin of its base URL and the model.
 */
export type ProviderStateSource =
  | { kind: "remote"; origin: string }
  | { kind: "cli"; provider: ProviderId }
  | { kind: "local"; provider: string; baseOrigin: string; model: string };

/**
 * Opaque continuity data a model or agent asked to get back (a Gemini thought signature, OpenRouter
 * reasoning_details), carried on the wire by REASONING_ENCRYPTED_VALUE. `value`: the remote's
 * encryptedValue as sent, the CLI's session ID, or opaque metadata from a historical local run.
 */
export interface StoredProviderState {
  /** A tool call of this (assistant) message, or this (tool) message itself. */
  target: { kind: "tool_call"; toolCallId: string } | { kind: "message" };
  source: ProviderStateSource;
  value: string;
  /** The enabled skill snapshot of a CLI session. Missing on sessions stored before skills. */
  skillsDigest?: string;
}

/** Largest provider state kept, in UTF-8 bytes; a larger one is dropped (logged), never failing the run. */
export const PROVIDER_STATE_MAX_BYTES = 64 * 1024;

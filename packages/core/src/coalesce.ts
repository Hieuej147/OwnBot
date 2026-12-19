import { PROVIDER_RETRY_EVENT } from "@ownbot/contracts";

/** An AG-UI frame as the event pipeline handles it: its type and its fields. */
export interface Frame {
  type: string;
  [field: string]: unknown;
}

/**
 * How the event pipeline writes a frame:
 * - boundary: written with the pending batch in one transaction, sent from the stored row;
 * - delta: sent at once, written later in a batch where it may be coalesced;
 * - other: sent at once, written later in a batch as is.
 */
export type FrameKind = "boundary" | "delta" | "other";

/**
 * Frames that change the run status, insert a messages row, must be durable before a side effect
 * (TOOL_CALL_END: the arguments are read before the tool runs) or replace several messages.
 */
const BOUNDARY_TYPES: ReadonlySet<string> = new Set([
  "RUN_STARTED",
  "RUN_FINISHED",
  "RUN_ERROR",
  "TEXT_MESSAGE_START",
  "REASONING_START",
  "REASONING_MESSAGE_START",
  "REASONING_MESSAGE_END",
  "REASONING_END",
  "TOOL_CALL_START",
  "TOOL_CALL_END",
  "TOOL_CALL_RESULT",
  "MESSAGES_SNAPSHOT",
  "SUBAGENT_STARTED",
  "SUBAGENT_FINISHED",
  "SUBAGENT_ERROR",
]);

/**
 * Delta frames: their string `delta` fields concatenate when coalesced. STATE_DELTA and
 * ACTIVITY_DELTA are not deltas here: a client applies each patch all or nothing and skips one
 * that fails (@ag-ui/client apply/default.ts:693-725), so a joined patch is not equivalent to its
 * parts; they are stored one row per frame, in order.
 */
const DELTA_TYPES: ReadonlySet<string> = new Set([
  "TEXT_MESSAGE_CONTENT",
  "TOOL_CALL_ARGS",
  "REASONING_MESSAGE_CONTENT",
]);

/**
 * The kind of a frame of type `type`. TOOL_CALL_START is a boundary when it opens the assistant
 * message holding the call; the caller passes `opensMessage: false` when that message exists.
 */
export function classifyFrame(type: string, options: { opensMessage?: boolean } = {}): FrameKind {
  if (type === "TOOL_CALL_START") return options.opensMessage === false ? "other" : "boundary";
  if (BOUNDARY_TYPES.has(type)) return "boundary";
  if (DELTA_TYPES.has(type)) return "delta";
  return "other";
}

/**
 * Types that do not touch the state of any message, call or activity other than the ids they name
 * (STATE_* touch only the shared state). Any other type, including RUN_*, MESSAGES_SNAPSHOT,
 * SUBAGENT_*, *_CHUNK (a continuation chunk names no id) and unknown types, touches everything.
 */
const SCOPED_TYPES: ReadonlySet<string> = new Set([
  ...DELTA_TYPES,
  "STATE_DELTA",
  "ACTIVITY_DELTA",
  "TEXT_MESSAGE_START",
  "TEXT_MESSAGE_END",
  "TOOL_CALL_START",
  "TOOL_CALL_END",
  "TOOL_CALL_RESULT",
  "REASONING_START",
  "REASONING_END",
  "REASONING_MESSAGE_START",
  "REASONING_MESSAGE_END",
  "REASONING_ENCRYPTED_VALUE",
  "STATE_SNAPSHOT",
  "ACTIVITY_SNAPSHOT",
  "CUSTOM",
  "RAW",
  "STEP_STARTED",
  "STEP_FINISHED",
]);

/** Fields naming a message, call or activity. Ids share one namespace: a call may own a message of its id. */
const ID_FIELDS = ["messageId", "toolCallId", "parentMessageId", "entityId"] as const;

/** The ids a scoped frame names. */
function scopesOf(frame: Frame): string[] {
  const scopes: string[] = [];
  for (const name of ID_FIELDS) {
    const value = frame[name];
    if (typeof value === "string") scopes.push(value);
  }
  return scopes;
}

/** The coalescing key of a well-formed delta, or null when the frame cannot be coalesced. */
function deltaKey(frame: Frame): string | null {
  if (!DELTA_TYPES.has(frame.type) || "metadata" in frame || typeof frame.delta !== "string") return null;
  const id = frame.type === "TOOL_CALL_ARGS" ? frame.toolCallId : frame.messageId;
  if (typeof id !== "string") return null;
  const sub = typeof frame.subagentRunId === "string" ? frame.subagentRunId : "";
  return JSON.stringify([frame.type, id, sub]);
}

/**
 * Whether `next` may be folded into `previous` (same key): the same fields, all equal except
 * `delta` and timestamp (the first frame's is kept). Neither has metadata (deltaKey).
 */
function sameFields(previous: Frame, next: Frame): boolean {
  const keys = Object.keys(previous);
  if (keys.length !== Object.keys(next).length) return false;
  return keys.every(
    (key) =>
      key in next &&
      (key === "delta" || key === "timestamp" || JSON.stringify(previous[key]) === JSON.stringify(next[key])),
  );
}

/**
 * Coalesces a batch of frames for the event log. A delta is folded into the
 * previous delta of the same key (type, message or call, subagent) only when no frame between
 * them touches that key: a frame naming its id, and any frame of a type that may touch every key
 * (RUN_*, MESSAGES_SNAPSHOT, *_CHUNK, unknown types). Text and arguments are concatenated;
 * STATE_* and ACTIVITY_* frames are never merged (DELTA_TYPES). So a delta only ever moves up past
 * frames that do not touch its key, other frames keep their order, every field is kept, and
 * folding the result gives what folding the batch gives. A delta with metadata, different fields
 * or a malformed key is kept as is. Pure: the input frames are not modified.
 */
export function coalesceDeltas(frames: readonly Frame[]): Frame[] {
  const out: Frame[] = [];
  /** Per key, the output index of the delta a later one of that key may fold into. */
  const open = new Map<string, { index: number; scopes: string[] }>();

  const touch = (frame: Frame): void => {
    if (!SCOPED_TYPES.has(frame.type) || (frame.type === "CUSTOM" && frame.name === PROVIDER_RETRY_EVENT)) {
      open.clear();
      return;
    }
    const scopes = new Set(scopesOf(frame));
    for (const [key, entry] of open) {
      if (entry.scopes.some((scope) => scopes.has(scope))) open.delete(key);
    }
  };

  for (const frame of frames) {
    const key = deltaKey(frame);
    const entry = key === null ? undefined : open.get(key);
    if (entry) {
      const previous = out[entry.index]!;
      if (sameFields(previous, frame)) {
        out[entry.index] = { ...previous, delta: (previous.delta as string) + (frame.delta as string) };
        continue;
      }
    }
    touch(frame);
    out.push(frame);
    if (key !== null) open.set(key, { index: out.length - 1, scopes: scopesOf(frame) });
  }
  return out;
}

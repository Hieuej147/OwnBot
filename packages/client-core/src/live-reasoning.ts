import { EventType, type BaseEvent } from "@ag-ui/client";
import type { ReasoningMessagePart } from "@assistant-ui/core";

type Flags = { truncated: boolean; interrupted: boolean };
// Neither the aggregator nor core's history importer keeps a completed empty/whitespace part.
export const EMPTY_REASONING_TEXT = "​";

/** A block's text as shown: a whitespace-only block is empty, shown by the marker (timing/flags stay). */
export function visibleReasoningText(text: string): string {
  return text.trim() === "" ? EMPTY_REASONING_TEXT : text;
}

// The pinned live aggregator keeps timing/ids but omits MESSAGE_END metadata. Flags only (never
// text), per thread and run, until the run ends (clearLiveReasoning): history then carries them.
const threads = new Map<string, Map<string, Map<string, Flags>>>();
export function noteReasoningFrame(threadId: string, runId: string, event: BaseEvent): void {
  if (event.type !== EventType.REASONING_MESSAGE_END || typeof event.messageId !== "string") return;
  const meta = (event as BaseEvent & { metadata?: { ownbot?: Partial<Flags> } }).metadata?.ownbot;
  const runs = threads.get(threadId) ?? new Map<string, Map<string, Flags>>();
  const flags = runs.get(runId) ?? new Map<string, Flags>();
  flags.set(event.messageId, { truncated: meta?.truncated === true, interrupted: meta?.interrupted === true });
  runs.set(runId, flags);
  threads.set(threadId, runs);
}
/** Forgets the flags of one run of the thread, or of all its runs. */
export function clearLiveReasoning(threadId: string | undefined, runId?: string): void {
  if (threadId === undefined) return;
  if (runId === undefined) {
    threads.delete(threadId);
    return;
  }
  const runs = threads.get(threadId);
  runs?.delete(runId);
  if (runs?.size === 0) threads.delete(threadId);
}
export function reasoningFlags(part: ReasoningMessagePart, threadId?: string): Flags {
  const meta = part.providerMetadata?.ownbot;
  if (meta) return { truncated: meta.truncated === true, interrupted: meta.interrupted === true };
  const id = part.providerMetadata?.agui?.reasoningId;
  if (typeof id !== "string" || threadId === undefined) return { truncated: false, interrupted: false };
  for (const flags of threads.get(threadId)?.values() ?? []) {
    const found = flags.get(id);
    if (found) return found;
  }
  return { truncated: false, interrupted: false };
}

/**
 * The pinned aggregator omits completed empty parts, and core's importer whitespace-only ones. A
 * block shows its whitespace only once real text follows it; a block that stays blank gets the
 * presentation-only marker, so its timing/flags stay visible. Never stored or sent.
 */
export function createReasoningVisibilityNormalizer() {
  const blank = new Map<string, string>();
  return (event: BaseEvent): BaseEvent[] => {
    const id = typeof event.messageId === "string" ? event.messageId : undefined;
    if (id === undefined) return [event];
    if (event.type === EventType.REASONING_MESSAGE_START) blank.set(id, "");
    if (event.type === EventType.REASONING_MESSAGE_CONTENT && blank.has(id) && typeof event.delta === "string") {
      const held = blank.get(id)! + event.delta;
      if (held.trim() === "") {
        blank.set(id, held);
        return [];
      }
      blank.delete(id);
      return [{ ...event, delta: held } as BaseEvent];
    }
    if (event.type === EventType.REASONING_MESSAGE_END && blank.delete(id)) {
      return [{ type: EventType.REASONING_MESSAGE_CONTENT, messageId: id, delta: EMPTY_REASONING_TEXT, ...(typeof event.subagentRunId === "string" ? { subagentRunId: event.subagentRunId } : {}) }, event];
    }
    return [event];
  };
}

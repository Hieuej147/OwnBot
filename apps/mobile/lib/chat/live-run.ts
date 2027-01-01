import { z } from "zod";
import type { SseFrame } from "../api/sse";

const MAX_FRAMES = 4_000;
const SAVE_DELAY_MS = 600;

const frameSchema = z.object({ event: z.string(), data: z.string(), seq: z.number().int().nonnegative() });

/**
 * The stored start of a running reply: its host events from RUN_STARTED through the last frame's
 * seq, so a new screen or process can draw it at once and follow the host from that cursor.
 */
export const liveRunSchema = z.object({
  runId: z.string().uuid(),
  startSeq: z.number().int().nonnegative(),
  /** The head of the history before the run, once the host named the run in GET /messages. */
  headId: z.string().nullable().optional(),
  frames: z.array(frameSchema).min(1).max(MAX_FRAMES),
});
export type LiveRun = z.infer<typeof liveRunSchema>;
type Frame = z.infer<typeof frameSchema>;

export interface LiveRunStore {
  peek(threadId: string): LiveRun | undefined;
  write(threadId: string, run: LiveRun): void;
  remove(threadId: string): void;
}

type Timers = { set: (run: () => void, ms: number) => unknown; clear: (timer: unknown) => void };
const realTimers: Timers = { set: (run, ms) => setTimeout(run, ms), clear: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>) };

/** Adjacent deltas of one message or tool call fold into one frame that keeps the later seq. */
function deltaKey(event: Record<string, unknown>): string | undefined {
  const { type, messageId, toolCallId, subagentRunId, delta } = event;
  if (typeof delta !== "string") return;
  if ((type === "TEXT_MESSAGE_CONTENT" || type === "REASONING_MESSAGE_CONTENT") && typeof messageId === "string") {
    return JSON.stringify([type, messageId, subagentRunId ?? null, Object.keys(event).sort()]);
  }
  if (type === "TOOL_CALL_ARGS" && typeof toolCallId === "string") {
    return JSON.stringify([type, toolCallId, subagentRunId ?? null, Object.keys(event).sort()]);
  }
}

/** Records the running reply of one thread, like rakazo's live snapshot saved 600 ms after it settles. */
export function createLiveRunLog(store: LiveRunStore, threadId: string, timers: Timers = realTimers) {
  let run: LiveRun | undefined;
  let lastDelta: { key: string; event: Record<string, unknown> } | undefined;
  let timer: unknown;

  function save() {
    if (timer !== undefined) timers.clear(timer);
    timer = undefined;
    if (run) store.write(threadId, { ...run, frames: [...run.frames] });
  }

  function schedule() {
    timer ??= timers.set(save, SAVE_DELAY_MS);
  }

  function drop(runId?: string) {
    const current = run ?? store.peek(threadId);
    if (!current || (runId !== undefined && current.runId !== runId)) return;
    if (timer !== undefined) timers.clear(timer);
    timer = undefined;
    run = undefined;
    lastDelta = undefined;
    store.remove(threadId);
  }

  function append(runId: string, frame: SseFrame) {
    if (frame.seq === undefined) return;
    let event: Record<string, unknown>;
    try { event = JSON.parse(frame.data) as Record<string, unknown>; } catch { return; }
    const stored: Frame = { event: frame.event, data: frame.data, seq: frame.seq };
    if (event.type === "RUN_STARTED") {
      run = { runId, startSeq: frame.seq, frames: [stored] };
      lastDelta = undefined;
      schedule();
      return;
    }
    if (!run) {
      // A reply resumed from the stored copy goes on from its last frame.
      const saved = store.peek(threadId);
      if (saved?.runId === runId) run = { ...saved, frames: [...saved.frames] };
    }
    if (!run || run.runId !== runId || frame.seq <= run.frames.at(-1)!.seq) return;
    if (event.type === "RUN_FINISHED" || event.type === "RUN_ERROR") { drop(runId); return; }
    const key = deltaKey(event);
    if (key !== undefined && lastDelta?.key === key) {
      lastDelta.event = { ...lastDelta.event, delta: `${lastDelta.event.delta as string}${event.delta as string}` };
      run.frames[run.frames.length - 1] = { ...stored, data: JSON.stringify(lastDelta.event) };
    } else {
      run.frames.push(stored);
      lastDelta = key === undefined ? undefined : { key, event };
    }
    // A reply too long to store replays from the host instead.
    if (run.frames.length > MAX_FRAMES) { drop(runId); return; }
    schedule();
  }

  return {
    append,
    drop,
    /** Names the history the run continues, so a saved copy with that head can show it at once. */
    setHead(runId: string, headId: string | null) {
      const current = run ?? store.peek(threadId);
      if (!current || current.runId !== runId || current.headId === headId) return;
      run = { ...current, headId, frames: [...current.frames] };
      lastDelta = undefined;
      schedule();
    },
    peek: (): LiveRun | undefined => run ?? store.peek(threadId),
    /** Writes a waiting save now; the app may be stopped while it is away. */
    flush() {
      if (timer !== undefined) save();
    },
  };
}

export type LiveRunLog = ReturnType<typeof createLiveRunLog>;

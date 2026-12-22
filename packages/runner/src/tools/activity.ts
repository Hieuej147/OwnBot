import { type BaseEvent, EventType } from "@ag-ui/core";
import {
  ACTIVITY_CHUNK_MAX_BYTES,
  ACTIVITY_MAX_CHUNKS,
  ACTIVITY_MAX_DELTAS,
  ACTIVITY_OUTPUT_MAX_BYTES,
  type ActivityChunk,
  SANDBOX_COMMAND_ACTIVITY,
  type SandboxCommandActivity,
  type SandboxCommandPatchOp,
  type SandboxCommandStatus,
} from "@ownbot/contracts";
import { createStreamRedactor } from "./redact-stream.ts";

/** How a command's output reached its end. */
export interface CommandEnd {
  status: Exclude<SandboxCommandStatus, "waiting" | "running">;
  exitCode: number | null;
}

/**
 * The live output of one command a tool call runs (contracts activity.ts, "sandbox.command"). Only
 * shown: the tool still returns its own bounded result, the one TOOL_CALL_RESULT the model reads.
 */
export interface CommandActivity {
  started?(): Promise<void>;
  heartbeat?(): void;
  output(stream: ActivityChunk["stream"], text: string): Promise<void>;
  /** Sends what is left and the end; later calls do nothing. Resolves with whether output was dropped. */
  finish(end: CommandEnd): Promise<{ truncated: boolean }>;
}

/** Opens the activity of the running call; `secrets` are redacted from its output, also across chunks. */
export type ReportCommand = (options: { secrets: readonly string[]; waiting?: boolean }) => Promise<CommandActivity>;

/** Arms a flush `ms` from now; returns its cancel. Tests inject one to flush when they decide. */
export type ScheduleFlush = (flush: () => void, ms: number) => () => void;

export const defaultScheduleFlush: ScheduleFlush = (flush, ms) => {
  const timer = setTimeout(flush, ms);
  timer.unref?.();
  return () => clearTimeout(timer);
};

/** How long output waits for more before it is sent, unless a whole chunk is waiting first. */
export const ACTIVITY_FLUSH_MS = 250;

/**
 * Most chunk runs (a stream's output between two sends or two switches of stream): with at most
 * ACTIVITY_OUTPUT_MAX_BYTES / ACTIVITY_CHUNK_MAX_BYTES cuts by size, chunks stay within ACTIVITY_MAX_CHUNKS.
 */
const MAX_RUNS = ACTIVITY_MAX_CHUNKS - ACTIVITY_OUTPUT_MAX_BYTES / ACTIVITY_CHUNK_MAX_BYTES;

const encoder = new TextEncoder();
const bytes = (text: string): number => encoder.encode(text).length;

/** The longest prefix of `text` within `max` UTF-8 bytes, at a code point boundary. */
function prefixUtf8(text: string, max: number): string {
  let size = 0;
  let end = 0;
  for (const char of text) {
    size += bytes(char);
    if (size > max) break;
    end += char.length;
  }
  return text.slice(0, end);
}

/** `text` cut into pieces of at most `max` UTF-8 bytes, at code point boundaries. */
function splitUtf8(text: string, max: number): string[] {
  const pieces: string[] = [];
  for (let rest = text; rest !== ""; ) {
    const piece = prefixUtf8(rest, max);
    pieces.push(piece);
    rest = rest.slice(piece.length);
  }
  return pieces;
}

/**
 * Starts the activity: one ACTIVITY_SNAPSHOT now, then ACTIVITY_DELTA appends of the redacted
 * output, coalesced (a delta once ACTIVITY_CHUNK_MAX_BYTES wait, or `flushMs` after output starts
 * waiting), and a last delta with the end. At most ACTIVITY_MAX_DELTAS deltas in all: once the
 * others are used, output waits for the last one. Output past ACTIVITY_OUTPUT_MAX_BYTES (or past
 * the chunk bound) is dropped, and the end says truncated. Frames go to `sink` one after another,
 * in order; the sink drops them once the run stopped writing.
 */
export async function startCommandActivity(options: {
  toolCallId: string;
  messageId: string;
  secrets: readonly string[];
  waiting?: boolean;
  heartbeat?: () => void;
  sink: (frame: BaseEvent) => Promise<void>;
  flushMs?: number;
  scheduleFlush?: ScheduleFlush;
}): Promise<CommandActivity> {
  const { toolCallId, messageId, sink } = options;
  const flushMs = options.flushMs ?? ACTIVITY_FLUSH_MS;
  const schedule = options.scheduleFlush ?? defaultScheduleFlush;
  const redactors = { stdout: createStreamRedactor(options.secrets), stderr: createStreamRedactor(options.secrets) };

  let pending: ActivityChunk[] = [];
  let pendingBytes = 0;
  let keptBytes = 0;
  let runs = 0;
  let deltas = 0;
  let truncated = false;
  let finished = false;
  let cancelFlush: (() => void) | null = null;
  let sent: Promise<void> = Promise.resolve();

  const send = (fields: Record<string, unknown>): Promise<void> => {
    const event = { messageId, activityType: SANDBOX_COMMAND_ACTIVITY, ...fields } as unknown as BaseEvent;
    sent = sent.then(() => sink(event));
    return sent;
  };

  const disarm = (): void => {
    cancelFlush?.();
    cancelFlush = null;
  };

  /** The waiting output as chunk operations, each at most ACTIVITY_CHUNK_MAX_BYTES. */
  const takeOps = (): SandboxCommandPatchOp[] => {
    const ops = pending.flatMap((chunk) =>
      splitUtf8(chunk.text, ACTIVITY_CHUNK_MAX_BYTES).map(
        (text): SandboxCommandPatchOp => ({ op: "add", path: "/chunks/-", value: { stream: chunk.stream, text } }),
      ),
    );
    pending = [];
    pendingBytes = 0;
    return ops;
  };

  /** Sends the waiting output as one delta, unless only the last delta is left (it takes the rest). */
  const flush = (): Promise<void> => {
    disarm();
    if (finished || pending.length === 0 || deltas >= ACTIVITY_MAX_DELTAS - 1) return sent;
    deltas += 1;
    return send({ type: EventType.ACTIVITY_DELTA, patch: takeOps() });
  };

  const keep = (stream: ActivityChunk["stream"], text: string): void => {
    if (text === "" || truncated) return;
    const room = ACTIVITY_OUTPUT_MAX_BYTES - keptBytes;
    const kept = bytes(text) <= room ? text : prefixUtf8(text, room);
    if (kept.length < text.length) truncated = true;
    if (kept === "") return;
    const last = pending.at(-1);
    if (last?.stream === stream) last.text += kept;
    else if (runs >= MAX_RUNS) {
      truncated = true;
      return;
    } else {
      runs += 1;
      pending.push({ stream, text: kept });
    }
    const size = bytes(kept);
    keptBytes += size;
    pendingBytes += size;
  };

  const initial: SandboxCommandActivity = { toolCallId, status: options.waiting ? "waiting" : "running", chunks: [] };
  await send({ type: EventType.ACTIVITY_SNAPSHOT, content: initial, replace: true });

  return {
    heartbeat: options.heartbeat,
    async started() {
      if (!finished && options.waiting) {
        // The extra status transition counts toward the same activity delta limit.
        deltas += 1;
        await send({
          type: EventType.ACTIVITY_DELTA,
          patch: [{ op: "replace", path: "/status", value: "running" }] satisfies SandboxCommandPatchOp[],
        });
      }
    },
    async output(stream, text) {
      if (finished) return;
      keep(stream, redactors[stream].push(text));
      if (pendingBytes >= ACTIVITY_CHUNK_MAX_BYTES) return flush();
      if (pending.length > 0 && cancelFlush === null && deltas < ACTIVITY_MAX_DELTAS - 1) {
        cancelFlush = schedule(() => void flush(), flushMs);
      }
    },
    async finish(end) {
      if (finished) return { truncated };
      for (const stream of ["stdout", "stderr"] as const) keep(stream, redactors[stream].end());
      disarm();
      finished = true;
      deltas += 1;
      await send({
        type: EventType.ACTIVITY_DELTA,
        patch: [
          ...takeOps(),
          { op: "replace", path: "/status", value: end.status },
          { op: "add", path: "/exitCode", value: end.exitCode },
          { op: "add", path: "/truncated", value: truncated },
        ] satisfies SandboxCommandPatchOp[],
      });
      return { truncated };
    },
  };
}

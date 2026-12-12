import type { RunStatus } from "@ownbot/contracts";
import { logEvent } from "../logging/logger.ts";

/**
  * One-line JSON log when a run ends failed/cancelled — ONLY metadata
  * (threadId, runId, phase, errorName, durationMs). NEVER log the conversation content,
  * URL, headers, key, stack.
 */
export function logRunTerminal(
  entry: {
    event: "run.failed" | "run.cancelled";
    threadId: string;
    runId: string;
    phase: string;
    errorName: string;
    durationMs: number;
  },
): void {
  logEvent({
    event: entry.event,
    threadId: entry.threadId,
    runId: entry.runId,
    phase: entry.phase,
    errorName: entry.errorName,
    durationMs: entry.durationMs,
  });
}

/**
 * One-line JSON log when a run transition loses the compare-and-set: another writer already
 * settled the run (first writer wins). Metadata only; `from` is the status found, null when the
 * run row is gone.
 */
export function logIllegalTransition(entry: {
  threadId: string;
  runId: string;
  from: RunStatus | null;
  to: RunStatus;
}): void {
  logEvent({ event: "run.illegal_transition", ...entry });
}

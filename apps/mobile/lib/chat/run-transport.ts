import { A2UI_PREVIEW_ACTIVITY, PROVIDER_RETRY_EVENT } from "@ownbot/contracts";
import { foregroundRequest, type HostRequest } from "../api/host";
import { readSse, type SseFrame } from "../api/sse";
import type { LiveRunLog } from "./live-run";

const MAX_RECONNECTS = 6;
const reconnectDelay = (attempt: number) => Math.min(500 * 2 ** (attempt - 1), 8_000);

class HostRefusedRun extends Error {
  constructor(status: number) { super(`HTTP ${status}`); }
}

/** Resolves true after the delay, or false when the signal aborts first. */
function pause(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(true); }, ms);
    function onAbort() { clearTimeout(timer); resolve(false); }
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Keep the event reducer attached while the foreground connection is paused or dropped. */
export function createRunTransport(request: HostRequest, threadId: string, log?: LiveRunLog) {
  let foreground: AbortSignal | undefined;
  const waiting = new Set<() => void>();

  function setForeground(signal: AbortSignal) {
    foreground = signal;
    waiting.forEach((wake) => wake());
  }

  function nextForeground(signal: AbortSignal): Promise<AbortSignal> {
    if (signal.aborted) return Promise.reject(signal.reason);
    if (foreground && !foreground.aborted) return Promise.resolve(foreground);
    return new Promise((resolve, reject) => {
      function dispose() {
        waiting.delete(wake);
        signal.removeEventListener("abort", onAbort);
      }
      function wake() { dispose(); resolve(foreground!); }
      function onAbort() { dispose(); reject(signal.reason); }
      waiting.add(wake);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** Without a response, the reply starts from `cursor` on the host, after frames the caller already has. */
  async function* frames(response: Response | undefined, scope: AbortSignal, runId: string, cursor: number,
    signal: AbortSignal, flush: () => void, completed: () => boolean): AsyncGenerator<SseFrame> {
    let canResume = true;
    // Reconnects in a row without a new event; a dropped connection retries like rakazo's live stream.
    let attempts = 0;
    let lastError: unknown = new Error("Network connection closed before the run finished.");
    while (!signal.aborted) {
      if (response) try {
        for await (const frame of readSse(response, AbortSignal.any([scope, signal]))) {
          if (frame.seq !== undefined && frame.seq <= cursor) continue;
          if (canResume && frame.seq === undefined) {
            const event = JSON.parse(frame.data) as { activityType?: string; name?: string } | null;
            // Previews and provider retry notices replace UI state. Unsequenced
            // output from in-process hosts cannot be deduplicated on reconnect.
            canResume = event?.activityType === A2UI_PREVIEW_ACTIVITY || event?.name === PROVIDER_RETRY_EVENT;
            if (!canResume) log?.drop(runId);
          }
          if (canResume) log?.append(runId, frame);
          yield frame;
          attempts = 0;
          if (frame.seq !== undefined) cursor = frame.seq;
        }
      } catch (error) {
        if (signal.aborted || error instanceof HostRefusedRun) throw error;
        lastError = error;
      }
      if (signal.aborted || completed()) return;
      // A pause for the background is not a failed connection.
      if (scope.aborted) attempts = 0;
      // Deliver any batched deltas before waiting. The cursor and reducer advance together.
      flush();
      while (!signal.aborted) {
        scope = await nextForeground(signal);
        if (!canResume) throw new DOMException("The run needs to be replayed from saved history.", "AbortError");
        if (attempts >= MAX_RECONNECTS) throw lastError;
        if (attempts > 0 && !await pause(reconnectDelay(attempts), AbortSignal.any([scope, signal]))) continue;
        attempts++;
        try {
          response = await foregroundRequest(request, scope)(`/api/threads/${threadId}/events?runId=${encodeURIComponent(runId)}`, {
            signal, headers: { Accept: "text/event-stream", "Last-Event-ID": String(cursor) },
          });
        } catch (error) {
          if (signal.aborted) throw error;
          lastError = error;
          continue;
        }
        // The host no longer has the run after this cursor: the caller replays it from history.
        if (response.status >= 400 && response.status < 500) {
          log?.drop(runId);
          throw new HostRefusedRun(response.status);
        }
        break;
      }
    }
  }

  return { current: () => foreground, setForeground, frames };
}

export type RunTransport = ReturnType<typeof createRunTransport>;

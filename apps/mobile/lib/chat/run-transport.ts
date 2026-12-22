import { A2UI_PREVIEW_ACTIVITY, PROVIDER_RETRY_EVENT } from "@ownbot/contracts";
import { foregroundRequest, type HostRequest } from "../api/host";
import { readSse, type SseFrame } from "../api/sse";

/** Keep the event reducer attached while the foreground connection is paused. */
export function createRunTransport(request: HostRequest, threadId: string) {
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

  async function* frames(response: Response, scope: AbortSignal, runId: string, cursor: number,
    signal: AbortSignal, flush: () => void, completed: () => boolean): AsyncGenerator<SseFrame> {
    let canResume = true;
    while (!signal.aborted) {
      try {
        for await (const frame of readSse(response, AbortSignal.any([scope, signal]))) {
          if (frame.seq !== undefined && frame.seq <= cursor) continue;
          if (canResume && frame.seq === undefined) {
            const event = JSON.parse(frame.data) as { activityType?: string; name?: string } | null;
            // Previews and provider retry notices replace UI state. Unsequenced
            // output from in-process hosts cannot be deduplicated on reconnect.
            canResume = event?.activityType === A2UI_PREVIEW_ACTIVITY || event?.name === PROVIDER_RETRY_EVENT;
          }
          yield frame;
          if (frame.seq !== undefined) cursor = frame.seq;
        }
      } catch (error) {
        if (signal.aborted || !scope.aborted) throw error;
      }
      if (!scope.aborted || signal.aborted || completed()) return;
      // Deliver any batched deltas before waiting. The cursor and reducer advance together.
      flush();
      while (!signal.aborted) {
        scope = await nextForeground(signal);
        if (!canResume) throw new DOMException("The run needs to be replayed from saved history.", "AbortError");
        try {
          response = await foregroundRequest(request, scope)(`/api/threads/${threadId}/events?runId=${encodeURIComponent(runId)}`, {
            signal, headers: { Accept: "text/event-stream", "Last-Event-ID": String(cursor) },
          });
          break;
        } catch (error) {
          if (signal.aborted || !scope.aborted) throw error;
        }
      }
    }
  }

  return { current: () => foreground, setForeground, frames };
}

export type RunTransport = ReturnType<typeof createRunTransport>;

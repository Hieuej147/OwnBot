import type { BaseEvent } from "@ag-ui/core";
import { EventEncoder } from "@ag-ui/encoder";
import { storedSeqOf } from "./event-log.ts";

export function sseHeaders(): Record<string, string> {
  const encoder = new EventEncoder();
  return {
    "content-type": encoder.getContentType(),
    "cache-control": "no-cache",
    connection: "keep-alive",
  };
}

/**
 * The events as an SSE body, read one event per pull (the reader's pace). Aborting the request or
 * cancelling the body returns the iterator, which detaches a run attachment. A frame read from
 * a stored row carries `id: <seq>`; AG-UI clients read only the `data:` line.
 */
export function encodeSseStream(
  events: AsyncIterable<BaseEvent>, onClose?: () => void, signal?: AbortSignal,
): ReadableStream<Uint8Array> {
  const encoder = new EventEncoder();
  const utf8 = new TextEncoder();
  const iterator = events[Symbol.asyncIterator]();
  let finished = false;
  let onAbort: (() => void) | undefined;
  function finish(): boolean {
    if (finished) return false;
    finished = true;
    if (onAbort) signal?.removeEventListener("abort", onAbort);
    onClose?.();
    return true;
  }
  async function detach() {
    await iterator.return?.();
  }
  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        if (!signal) return;
        onAbort = () => {
          if (!finish()) return;
          controller.close();
          void detach().catch(() => {});
        };
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      },
      async pull(controller) {
        try {
          const next = await iterator.next();
          if (finished) return;
          if (next.done) {
            finish();
            controller.close();
          } else {
            const seq = storedSeqOf(next.value);
            const id = seq === undefined ? "" : `id: ${seq}\n`;
            controller.enqueue(utf8.encode(id + encoder.encodeSSE(next.value)));
          }
        } catch {
          // The source failed: the stream ends where it is.
          if (!finish()) return;
          controller.close();
          await detach();
        }
      },
      async cancel() {
        if (finish()) await detach();
      },
    },
    { highWaterMark: 0 },
  );
}

export function sseResponse(events: AsyncIterable<BaseEvent>, onClose?: () => void, signal?: AbortSignal): Response {
  return new Response(encodeSseStream(events, onClose, signal), { headers: sseHeaders() });
}

import type { BaseEvent } from "@ag-ui/core";
import { EventEncoder } from "@ag-ui/encoder";
import { trackSseConnection } from "../metrics/sse-metrics.ts";
import { storedSeqOf } from "./event-log.ts";

const KEEPALIVE_MS = 15_000;

export function sseHeaders(): Record<string, string> {
  const encoder = new EventEncoder();
  return {
    "content-type": encoder.getContentType(),
    "cache-control": "no-cache",
    connection: "keep-alive",
  };
}

/**
 * Stream one event at a time. While a read waits for an event, send SSE comments without IDs.
 * Aborting or cancelling returns the iterator and detaches the run attachment.
 */
export function encodeSseStream(
  events: AsyncIterable<BaseEvent>, onClose?: () => void, signal?: AbortSignal,
): ReadableStream<Uint8Array> {
  const encoder = new EventEncoder();
  const utf8 = new TextEncoder();
  const iterator = events[Symbol.asyncIterator]();
  let finished = false;
  let onAbort: (() => void) | undefined;
  let reading = false;
  let frame: Uint8Array | undefined;
  let wakeReader: (() => void) | undefined;
  function finish(): boolean {
    if (finished) return false;
    finished = true;
    frame = undefined;
    wakeReader?.();
    if (onAbort) signal?.removeEventListener("abort", onAbort);
    onClose?.();
    return true;
  }
  async function detach() {
    await iterator.return?.();
  }
  async function readNext(controller: ReadableStreamDefaultController<Uint8Array>) {
    reading = true;
    try {
      const next = await iterator.next();
      if (finished) return;
      if (next.done) {
        finish();
        controller.close();
        return;
      }
      const seq = storedSeqOf(next.value);
      const id = seq === undefined ? "" : `id: ${seq}\n`;
      frame = utf8.encode(id + encoder.encodeSSE(next.value));
      wakeReader?.();
    } catch {
      // The source failed: the stream ends where it is.
      if (!finish()) return;
      controller.close();
      await detach().catch(() => {});
    }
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
        // After a comment, the next pull keeps waiting on the same iterator read.
        if (!reading) void readNext(controller);
        if (!frame && !finished) await new Promise<void>((resolve) => {
          const timer = setTimeout(() => wakeReader?.(), KEEPALIVE_MS);
          timer.unref();
          wakeReader = () => {
            clearTimeout(timer);
            wakeReader = undefined;
            resolve();
          };
        });
        if (finished) return;
        if (frame) {
          controller.enqueue(frame);
          frame = undefined;
          reading = false;
        } else {
          controller.enqueue(utf8.encode(": keepalive\n\n"));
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
  const close = trackSseConnection();
  try {
    return new Response(encodeSseStream(events, () => { close(); onClose?.(); }, signal), { headers: sseHeaders() });
  } catch (error) {
    close();
    throw error;
  }
}

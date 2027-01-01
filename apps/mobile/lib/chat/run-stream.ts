import { EventType, type BaseEvent, type RunAgentInput } from "@ag-ui/client";
import { createSnapshotNormalizer } from "@ownbot/client-core";
import { readSse, type SseFrame } from "../api/sse";
import { createContentEventNormalizer } from "../content/surface-events";

export type ScheduleFrame = (flush: () => void) => () => void;

export const animationFrame: ScheduleFrame = (flush) => {
  const id = requestAnimationFrame(flush);
  return () => cancelAnimationFrame(id);
};

type TextDelta = BaseEvent & { messageId: string; delta: string; subagentRunId?: string };

function isTextDelta(event: BaseEvent): event is TextDelta {
  return event.type === EventType.TEXT_MESSAGE_CONTENT && "messageId" in event && typeof event.messageId === "string" &&
    "delta" in event && typeof event.delta === "string";
}

export function isTerminal(event: BaseEvent): boolean {
  return event.type === EventType.RUN_FINISHED || event.type === EventType.RUN_ERROR;
}

/** Coalesce adjacent text deltas on a frame. Flush before lifecycle and tool events to preserve order. */
export function frameRunResponse(
  response: Response,
  signal: AbortSignal,
  history: RunAgentInput["messages"],
  schedule: ScheduleFrame = animationFrame,
  onTerminal?: () => void,
  observe?: (event?: BaseEvent) => void,
  frames: (signal: AbortSignal, flush: () => void, completed: () => boolean) => AsyncIterable<SseFrame> =
    (reading) => readSse(response, reading),
): Response {
  if (!response.ok) return response;
  const encoder = new TextEncoder();
  const normalize = createSnapshotNormalizer(history);
  const contentEvent = createContentEventNormalizer();
  const cancelRead = new AbortController();
  const reading = AbortSignal.any([signal, cancelRead.signal]);
  let pending: TextDelta | undefined;
  let cancelFrame: (() => void) | undefined;
  let terminal = false;
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      const emit = (event: BaseEvent) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      function flush() {
        cancelFrame?.();
        cancelFrame = undefined;
        if (pending && !reading.aborted) emit(pending);
        pending = undefined;
      }
      try {
        for await (const frame of frames(reading, flush, () => terminal)) {
          const raw: unknown = JSON.parse(frame.data);
          if (!raw || typeof raw !== "object" || !("type" in raw) || typeof raw.type !== "string") {
            throw new Error("OwnBot sent an invalid run event.");
          }
          observe?.(raw as BaseEvent);
          for (const normalized of normalize(raw as BaseEvent)) {
            const event = contentEvent(normalized);
            if (!event) continue;
            if (isTextDelta(event)) {
              if (pending?.messageId === event.messageId && pending.subagentRunId === event.subagentRunId) {
                pending.delta += event.delta;
              } else {
                flush();
                pending = { ...event };
                cancelFrame = schedule(flush);
              }
            } else {
              flush();
              if (isTerminal(event)) {
                terminal = true;
                onTerminal?.();
              }
              emit(event);
            }
          }
        }
        flush();
        if (cancelRead.signal.aborted) return;
        if (signal.aborted) throw signal.reason;
        if (!terminal) throw new Error("Network connection closed before the run finished.");
        controller.close();
      } catch (error) {
        cancelFrame?.();
        if (cancelRead.signal.aborted) return;
        // The run already ended. Android reports a socket closed after the last event as a connection abort.
        if (terminal && !signal.aborted) controller.close();
        else controller.error(error);
      } finally {
        observe?.();
      }
    },
    cancel() {
      cancelFrame?.();
      cancelRead.abort();
      observe?.();
    },
  });
  // React Native's global Response constructor cannot wrap a ReadableStream.
  return new Proxy(response, {
    get(target, property) {
      if (property === "body") return body;
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

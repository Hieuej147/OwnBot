import { EventType, type BaseEvent } from "@ag-ui/core";
import {
  INTERNAL_RUN_ERROR_MESSAGE,
  INTERRUPTED_RUN_ERROR_MESSAGE,
  REFUSED_RUN_ERROR_MESSAGE,
  SANDBOX_BUSY_RUN_ERROR_MESSAGE,
  remoteRunErrorMessage,
  providerRunErrorMessage,
  TIMEOUT_RUN_ERROR_MESSAGE,
  type InternalEvent,
  type InternalMessageRole,
  type RunErrorCode,
  type ReasoningEvent,
  type ToolCallResultPayload,
} from "@ownbot/contracts";

type MapperFrame = BaseEvent & { [field: string]: unknown };

export const CLIENT_SAFE_EVENT_TYPES: ReadonlySet<string> = new Set<string>([
  EventType.REASONING_START,
  EventType.REASONING_MESSAGE_START,
  EventType.REASONING_MESSAGE_CONTENT,
  EventType.REASONING_MESSAGE_END,
  EventType.REASONING_END,
  EventType.RUN_STARTED,
  EventType.RUN_FINISHED,
  EventType.RUN_ERROR,
  EventType.TEXT_MESSAGE_START,
  EventType.TEXT_MESSAGE_CONTENT,
  EventType.TEXT_MESSAGE_END,
  EventType.TOOL_CALL_START,
  EventType.TOOL_CALL_ARGS,
  EventType.TOOL_CALL_END,
  EventType.TOOL_CALL_RESULT,
]);

export class UnsupportedClientEventError extends Error {
  constructor(readonly agUiType: string) {
    super(`event type ${agUiType} is not supported by @ag-ui/client 0.0.59`);
    this.name = "UnsupportedClientEventError";
  }
}

function textRole(role: InternalMessageRole): "assistant" | "user" | "system" {
  return role === "tool" ? "assistant" : role;
}

/**
 * The RUN_ERROR frame of a failure. An internal failure's message never reaches a client: it may
 * carry SQL, parameters or user content (the executor logs the cause, run.internal_error); an
 * interrupted, timed-out, remote or refused run gets its fixed message.
 */
export function runErrorFrame(code: RunErrorCode, message: string): MapperFrame {
  switch (code) {
    case "provider":
      return { type: EventType.RUN_ERROR, message: providerRunErrorMessage(message), code };
    case "cancelled":
      return { type: EventType.RUN_ERROR, message, code };
    case "interrupted":
      return { type: EventType.RUN_ERROR, message: INTERRUPTED_RUN_ERROR_MESSAGE, code };
    case "timeout":
      return { type: EventType.RUN_ERROR, message: TIMEOUT_RUN_ERROR_MESSAGE, code };
    case "remote":
      return { type: EventType.RUN_ERROR, message: remoteRunErrorMessage(message), code };
    case "refused":
      return { type: EventType.RUN_ERROR, message: REFUSED_RUN_ERROR_MESSAGE, code };
    case "sandbox_busy":
      return { type: EventType.RUN_ERROR, message: SANDBOX_BUSY_RUN_ERROR_MESSAGE, code };
    default:
      return { type: EventType.RUN_ERROR, message: INTERNAL_RUN_ERROR_MESSAGE, code: "internal" };
  }
}

/** TOOL_CALL_RESULT has no error field in AG-UI 0.0.59: the reason goes in metadata.ownbot. */
export function toolResultFrame(result: Omit<ToolCallResultPayload, "threadId" | "runId">): MapperFrame {
  return {
    type: EventType.TOOL_CALL_RESULT,
    messageId: result.messageId,
    toolCallId: result.toolCallId,
    content: result.content,
    role: "tool",
    ...(result.error !== undefined ? { metadata: { ownbot: { error: result.error } } } : {}),
  };
}

const reasoningTypes = {
  REASONING_START: EventType.REASONING_START,
  REASONING_END: EventType.REASONING_END,
  REASONING_MESSAGE_START: EventType.REASONING_MESSAGE_START,
  REASONING_MESSAGE_CONTENT: EventType.REASONING_MESSAGE_CONTENT,
  REASONING_MESSAGE_END: EventType.REASONING_MESSAGE_END,
};
const reasoningFrame = (event: ReasoningEvent): MapperFrame => ({ ...event, type: reasoningTypes[event.type] });

export interface AgUiMapper {
  map(event: InternalEvent): MapperFrame[];
}

export function createAgUiMapper(): AgUiMapper {
  const reasoningIds = new Map<string, string>();
  const openMessages = new Set<string>();
  const openToolCalls = new Set<string>();

  /** A run ends with no message or tool call left open (verifyEvents refuses RUN_FINISHED otherwise). */
  const closeOpen = (): MapperFrame[] => {
    const events = [
      ...[...reasoningIds.values()].flatMap((messageId) => [reasoningFrame({ type: "REASONING_MESSAGE_END", messageId, timestamp: Date.now(), metadata: { ownbot: { truncated: false, interrupted: true } } }), reasoningFrame({ type: "REASONING_END", messageId, timestamp: Date.now() })]),
      ...[...openToolCalls].map((toolCallId) => ({ type: EventType.TOOL_CALL_END, toolCallId })),
      ...[...openMessages].map((messageId) => ({ type: EventType.TEXT_MESSAGE_END, messageId })),
    ];
    reasoningIds.clear();
    openToolCalls.clear();
    openMessages.clear();
    return events;
  };

  const runError = (message: string, code: RunErrorCode): MapperFrame[] => [...closeOpen(), runErrorFrame(code, message)];

  const ensure = (events: MapperFrame[]): MapperFrame[] => {
    for (const event of events) {
      if (!CLIENT_SAFE_EVENT_TYPES.has(event.type)) {
        throw new UnsupportedClientEventError(event.type);
      }
    }
    return events;
  };

  return {
    map(event) {
      switch (event.type) {
        case "reasoning": {
          const { phase, id, delta, kind } = event.payload;
          const timestamp = Date.now();
          if (phase === "start") {
            // One reasoning message is open at a time (the gate's rule): a provider block starting
            // while another is open ends it; a reused open id marks the earlier one interrupted.
            const closing = [...reasoningIds].flatMap(([providerId, previous]) => [
              reasoningFrame({ type: "REASONING_MESSAGE_END", messageId: previous, timestamp, metadata: { ownbot: { truncated: false, ...(providerId === id ? { interrupted: true } : {}) } } }),
              reasoningFrame({ type: "REASONING_END", messageId: previous, timestamp }),
            ]);
            reasoningIds.clear();
            const messageId = crypto.randomUUID();
            reasoningIds.set(id, messageId);
            return [...closing, reasoningFrame({ type: EventType.REASONING_START, messageId, timestamp }), reasoningFrame({ type: EventType.REASONING_MESSAGE_START, messageId, role: "reasoning", timestamp })];
          }
          const messageId = reasoningIds.get(id);
          if (!messageId) return [];
          if (phase === "delta") return delta ? [reasoningFrame({ type: EventType.REASONING_MESSAGE_CONTENT, messageId, delta, timestamp })] : [];
          reasoningIds.delete(id);
          return [reasoningFrame({ type: EventType.REASONING_MESSAGE_END, messageId, timestamp, metadata: { ownbot: { truncated: false, ...(kind ? { kind } : {}) } } }), reasoningFrame({ type: EventType.REASONING_END, messageId, timestamp })];
        }
        case "run.started":
          return ensure([
            {
              type: EventType.RUN_STARTED,
              threadId: event.payload.threadId,
              runId: event.payload.runId,
            },
          ]);
        case "thread.message.created":
          openMessages.add(event.payload.messageId);
          return ensure([
            {
              type: EventType.TEXT_MESSAGE_START,
              messageId: event.payload.messageId,
              role: textRole(event.payload.role),
            },
          ]);
        case "thread.progress": {
          // Content is only legal inside START/END: a delta for a message the runtime never
          // opened opens it as an assistant message.
          const start: MapperFrame[] = [];
          if (!openMessages.has(event.payload.messageId)) {
            openMessages.add(event.payload.messageId);
            start.push({
              type: EventType.TEXT_MESSAGE_START,
              messageId: event.payload.messageId,
              role: "assistant",
            });
          }
          return ensure([
            ...start,
            {
              type: EventType.TEXT_MESSAGE_CONTENT,
              messageId: event.payload.messageId,
              delta: event.payload.delta,
            },
          ]);
        }
        case "thread.message.ended": {
          if (!openMessages.delete(event.payload.messageId)) return [];
          return ensure([{ type: EventType.TEXT_MESSAGE_END, messageId: event.payload.messageId }]);
        }
        case "tool.call.started":
          openToolCalls.add(event.payload.toolCallId);
          return ensure([
            {
              type: EventType.TOOL_CALL_START,
              toolCallId: event.payload.toolCallId,
              toolCallName: event.payload.toolName,
              parentMessageId: event.payload.parentMessageId,
            },
          ]);
        case "tool.call.args":
          // Arguments are only legal between START and END.
          if (!openToolCalls.has(event.payload.toolCallId)) return [];
          return ensure([
            { type: EventType.TOOL_CALL_ARGS, toolCallId: event.payload.toolCallId, delta: event.payload.delta },
          ]);
        case "tool.call.ended":
          if (!openToolCalls.delete(event.payload.toolCallId)) return [];
          return ensure([{ type: EventType.TOOL_CALL_END, toolCallId: event.payload.toolCallId }]);
        case "tool.call.state":
          // Not one of the client's types on purpose: the executor logs it and never sends it on
          // (toWireEvent). The source rides in metadata.ownbot, as the log keeps it.
          return [
            {
              type: EventType.REASONING_ENCRYPTED_VALUE,
              subtype: "tool-call",
              entityId: event.payload.toolCallId,
              encryptedValue: event.payload.value,
              metadata: { ownbot: { source: event.payload.source } },
            },
          ];
        case "tool.call.result":
          return ensure([toolResultFrame(event.payload)]);
        case "run.completed":
          return ensure([
            ...closeOpen(),
            {
              type: EventType.RUN_FINISHED,
              threadId: event.payload.threadId,
              runId: event.payload.runId,
              outcome: { type: "success" },
            },
          ]);
        case "run.interrupted":
          return ensure([
            ...closeOpen(),
            {
              type: EventType.RUN_FINISHED,
              threadId: event.payload.threadId,
              runId: event.payload.runId,
              outcome: { type: "interrupt", interrupts: event.payload.interrupts },
            },
          ]);
        case "run.failed":
          return ensure(runError(event.payload.message, event.payload.code ?? "internal"));
        case "run.cancelled":
          return ensure(runError(event.payload.message ?? "cancelled by user", "cancelled"));
      }
    },
  };
}

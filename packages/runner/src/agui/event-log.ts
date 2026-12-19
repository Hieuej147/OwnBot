import { EventType, type BaseEvent, type Message, type ResumeEntry } from "@ag-ui/core";
import {
  INTERNAL_EVENT_TYPES,
  IDLE_TIMEOUT_RUN_ERROR_MESSAGE,
  INTERNAL_RUN_ERROR_MESSAGE,
  INTERRUPTED_RUN_ERROR_MESSAGE,
  MESSAGE_LINKED_EVENT,
  REFUSED_RUN_ERROR_MESSAGE,
  remoteRunErrorMessage,
  providerRunErrorMessage,
  SANDBOX_BUSY_RUN_ERROR_MESSAGE,
  TIMEOUT_RUN_ERROR_MESSAGE,
  OWNBOT_EVENT_PREFIX,
  type BotMessageOrigin,
  type Attachment,
  type MessageLinkedPayload,
} from "@ownbot/contracts";

/** An events row as the log stores it: the AG-UI frame type and the frame itself. */
export interface LoggedEvent {
  runId: string | null;
  type: string;
  payload: unknown;
}

/** The log row of a frame the server emits. */
export function loggedFrame(runId: string, frame: BaseEvent): LoggedEvent {
  return { runId, type: frame.type, payload: frame };
}

/**
 * The log row of RUN_STARTED: the frame plus `input` holding only the user messages the server
 * accepted for this run (not the client's transcript), so the log alone rebuilds them, and the
 * answers to interrupts the run resumes.
 */
export function loggedRunStarted(
  frame: BaseEvent,
  input: { threadId: string; runId: string; messages: (Message & { botMessage?: BotMessageOrigin; attachments?: Attachment[]; setup?: true; voice?: true })[]; resume?: ResumeEntry[] },
): LoggedEvent {
  return { runId: input.runId, type: frame.type, payload: { ...frame, input } };
}

/** The log row placing an inserted message in the thread's tree; stored only, never sent. */
export function loggedMessageLinked(
  runId: string,
  linked: { id: string; parentId: string | null },
): LoggedEvent {
  const payload: MessageLinkedPayload = {
    type: MESSAGE_LINKED_EVENT,
    messageId: linked.id,
    parentId: linked.parentId,
  };
  return { runId, type: MESSAGE_LINKED_EVENT, payload };
}

const LEGACY_EVENT_TYPES: ReadonlySet<string> = new Set(INTERNAL_EVENT_TYPES);

/**
 * The frame a client receives for a stored event, or null when it is not sent: OwnBot's own
 * events, rows from before the log stored AG-UI, and REASONING_ENCRYPTED_VALUE (provider state,
 * private: only ever sent back to the provider or agent that gave it). RUN_STARTED goes out without its stored
 * `input`. Known error codes use their fixed public messages, including when reading rows
 * that predate error normalization.
 * Used for live emission, so what a client saw is what the log replays.
 */
export function toWireEvent(stored: { type: string; payload: unknown }): BaseEvent | null {
  if (
    stored.type.startsWith(OWNBOT_EVENT_PREFIX) ||
    LEGACY_EVENT_TYPES.has(stored.type) ||
    stored.type === EventType.REASONING_ENCRYPTED_VALUE
  ) {
    return null;
  }
  const frame = stored.payload as BaseEvent;
  if (stored.type === EventType.RUN_STARTED) {
    const wire: Record<string, unknown> = { ...frame };
    delete wire.input;
    return wire as BaseEvent;
  }
  if (stored.type === EventType.RUN_ERROR) {
    const { code } = frame as { code?: unknown };
    if (code === "interrupted") return { ...frame, message: INTERRUPTED_RUN_ERROR_MESSAGE } as BaseEvent;
    if (code === "timeout") {
      const message = "message" in frame && frame.message === IDLE_TIMEOUT_RUN_ERROR_MESSAGE
        ? IDLE_TIMEOUT_RUN_ERROR_MESSAGE : TIMEOUT_RUN_ERROR_MESSAGE;
      return { ...frame, message } as BaseEvent;
    }
    const message = "message" in frame ? frame.message : undefined;
    if (code === "remote") return { ...frame, message: remoteRunErrorMessage(message) } as BaseEvent;
    if (code === "provider") return { ...frame, message: providerRunErrorMessage(message) } as BaseEvent;
    if (code === "refused") return { ...frame, message: REFUSED_RUN_ERROR_MESSAGE } as BaseEvent;
    if (code === "sandbox_busy") return { ...frame, message: SANDBOX_BUSY_RUN_ERROR_MESSAGE } as BaseEvent;
    if (code !== "cancelled") {
      return { ...frame, message: INTERNAL_RUN_ERROR_MESSAGE } as BaseEvent;
    }
  }
  return frame;
}

const storedSeqs = new WeakMap<BaseEvent, number>();

/** toWireEvent of a stored row, remembering the row's seq for the frame's SSE `id:` line. */
export function storedWireEvent(row: { seq: number; type: string; payload: unknown }): BaseEvent | null {
  const wire = toWireEvent(row);
  if (wire) storedSeqs.set(wire, row.seq);
  return wire;
}

/** The seq of the stored row a frame was read from (storedWireEvent); undefined for a live frame. */
export function storedSeqOf(frame: BaseEvent): number | undefined {
  return storedSeqs.get(frame);
}

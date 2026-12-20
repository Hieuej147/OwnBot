import { createReasoningGate, PLAN_ACTIVITY, redactCliOutput, ReasoningSequenceError, remoteModelErrorCode, RunSubmissionSchema, type RemoteModelErrorCode } from "@ownbot/contracts";
import { type BaseEvent, contentHasMedia, contentToText, EventType, type ContentPart, type TokenUsage } from "@ag-ui/core";
import { EventSchema } from "@ag-ui/core/schemas";
import { transformChunks, verifyEvents } from "@ag-ui/client";
import { Subject } from "rxjs";
import { isNativeA2uiActivity } from "./native-a2ui.ts";

/**
 * Why a remote stream was refused. One bad event fails the whole run
 * (fail-closed); the reason goes to the server log, never what the remote sent.
 */
export type IngressFailure =
  | "invalid_json"
  | "invalid_event"
  | "wire_id_mismatch"
  | "out_of_order"
  | "second_run"
  | "role_not_allowed"
  /** An interrupt names a tool call the stream neither started nor listed in a snapshot. */
  | "unknown_tool_call"
  | "unsupported_interrupt";

export class IngressError extends Error {
  constructor(readonly failure: IngressFailure) {
    super(`remote stream refused: ${failure}`);
    this.name = "IngressError";
  }
}

/** Longest name a remote may give a tool call or a subagent, in code points; longer is cut. */
export const REMOTE_NAME_MAX_LENGTH = 200;
/** Longest description, error or interrupt message kept from a remote, in code points. */
export const REMOTE_TEXT_MAX_LENGTH = 2_000;
/** Most interrupts one remote run may end with. */
export const REMOTE_MAX_INTERRUPTS = 16;

/**
 * Unsupported remote event types are dropped before processing. RAW and
 * rawEvent may carry anything; generic STATE_* and ACTIVITY_* need JSON Patch on the server; CUSTOM, STEP_*
 * and THINKING_* have no use here. REASONING_ENCRYPTED_VALUE is taken only about a tool call or a
 * tool message of the run (provider state); the rest of it is dropped too.
 */
const DROPPED_TYPES: ReadonlySet<string> = new Set([
  EventType.RAW,
  EventType.STATE_SNAPSHOT,
  EventType.STATE_DELTA,
  EventType.ACTIVITY_SNAPSHOT,
  EventType.ACTIVITY_DELTA,
  EventType.CUSTOM,
  EventType.STEP_STARTED,
  EventType.STEP_FINISHED,
]);

const LEGACY_THINKING_TYPES = new Set([
  "THINKING_START", "THINKING_END", "THINKING_TEXT_MESSAGE_START",
  "THINKING_TEXT_MESSAGE_CONTENT", "THINKING_TEXT_MESSAGE_END",
]);
const KNOWN_TYPES = new Set<string>(Object.values(EventType));
const TEXT_ROLES = ["assistant", "developer", "system", "user"];
const MESSAGE_ROLES = [...TEXT_ROLES, "activity", "reasoning", "tool"];
const CONTENT_TYPES = ["text", "image", "audio", "video", "document"];
const CONTENT_SOURCES = ["data", "url", "file"];

function unknownField(value: unknown, field: string, known: readonly string[]) {
  if (!value || typeof value !== "object") return false;
  const candidate = (value as Fields)[field];
  return typeof candidate === "string" && !known.includes(candidate);
}

/** How a remote run ended, as far as the ingress saw. */
export type IngressOutcome =
  | { kind: "open" }
  | { kind: "finished" }
  /** The remote sent RUN_ERROR. Only exact model error codes may cross this boundary. */
  | { kind: "remote_error"; code: RemoteModelErrorCode | undefined };

export interface Ingress {
  /**
   * The frames one SSE event of the remote becomes, in order: none (dropped, or the remote's
   * RUN_STARTED), one, or several (a chunk that opens a message). Throws IngressError.
   */
  accept(data: string): BaseEvent[];
  readonly outcome: IngressOutcome;
  /** The token usage the remote reported with its terminal; null when none. */
  readonly usage: TokenUsage[] | null;
  readonly modern: boolean;
  readonly canDispatchHostTools: boolean;
  /** Frames dropped, by type ("after_terminal" for anything after the terminal). */
  readonly dropped: ReadonlyMap<string, number>;
}

type Fields = Record<string, unknown>;

const cut = (text: string, max: number): string => {
  const points = Array.from(text);
  return points.length > max ? points.slice(0, max).join("") : text;
};

/** The fields of `source` named in `names` that are present (not undefined). */
function pick(source: Fields, names: readonly string[]): Fields {
  const out: Fields = {};
  for (const name of names) if (source[name] !== undefined) out[name] = source[name];
  return out;
}

/**
 * True for an absent response schema or the AG-UI tool-approval shape the client answers with
 * {approved, reason?} (agui/interrupts.ts APPROVAL_RESPONSE_SCHEMA): an object type whose only
 * properties are approved (boolean), reason (string) and editedArgs (object), requiring at most
 * approved. editedArgs is the AG-UI approve-with-edits field (pydantic-ai offers it); the client
 * never sends it, so the call runs as proposed.
 */
function isApprovalSchema(schema: unknown): boolean {
  if (schema === undefined) return true;
  if (typeof schema !== "object" || schema === null || Array.isArray(schema)) return false;
  const { type, properties, required, ...rest } = schema as Fields;
  if (Object.keys(rest).some((key) => key !== "additionalProperties" && key !== "$schema")) return false;
  if (type !== "object" || typeof properties !== "object" || properties === null) return false;
  const entries = Object.entries(properties as Fields);
  const acceptsOnly = (value: unknown, expected: string) =>
    typeof value === "object" && value !== null && Object.keys(value).length === 1 && (value as Fields).type === expected;
  const expected: Record<string, string> = { approved: "boolean", reason: "string", editedArgs: "object" };
  if (!entries.some(([name]) => name === "approved")) return false;
  for (const [name, value] of entries) {
    if (!Object.hasOwn(expected, name) || !acceptsOnly(value, expected[name]!)) return false;
  }
  return required === undefined || (Array.isArray(required) && required.every((name) => name === "approved"));
}

/**
 * Text a reasoning block interrupts goes on in a new, server-minted message, as the built-in runtime
 * does: live clients start a new text part after reasoning, and stored rows keep one
 * row per message, so a remote text id open across reasoning, or started again after it, would
 * replay in another order. Applied to verified frames (one scope per subagentRunId).
 */
function createTextSegments(): (event: Fields) => Fields[] {
  const mint = () => crypto.randomUUID();
  /** The remote's text ids, by its id: the id their current segment is written under, and their scope. */
  const texts = new Map<string, { current: string; scope: string | undefined; open: boolean; cut: boolean; stale: boolean }>();
  const scoped = (scope: string | undefined) => (scope === undefined ? {} : { subagentRunId: scope });
  return (event) => {
    const type = event.type as string;
    const scope = event.subagentRunId as string | undefined;
    if (type === EventType.REASONING_START || type === EventType.REASONING_MESSAGE_START) {
      const ended: Fields[] = [];
      for (const text of texts.values()) {
        if (text.scope !== scope) continue;
        text.stale = true;
        if (text.open && !text.cut) {
          text.cut = true;
          ended.push({ type: EventType.TEXT_MESSAGE_END, messageId: text.current, ...scoped(scope) });
        }
      }
      return [...ended, event];
    }
    if (type !== EventType.TEXT_MESSAGE_START && type !== EventType.TEXT_MESSAGE_CONTENT && type !== EventType.TEXT_MESSAGE_END) return [event];
    const id = event.messageId as string;
    const text = texts.get(id);
    if (type === EventType.TEXT_MESSAGE_START) {
      // Started again after a reasoning block: a new segment (verifyEvents allows a restart).
      const current = text?.stale ? mint() : (text?.current ?? id);
      texts.set(id, { current, scope, open: true, cut: false, stale: false });
      return [{ ...event, messageId: current }];
    }
    if (!text) return [event];
    if (type === EventType.TEXT_MESSAGE_END) {
      text.open = false;
      if (text.cut) {
        text.cut = false;
        return [];
      }
      return [{ ...event, messageId: text.current }];
    }
    if (!text.cut) return [{ ...event, messageId: text.current }];
    text.current = mint();
    text.cut = false;
    text.stale = false;
    return [
      { type: EventType.TEXT_MESSAGE_START, messageId: text.current, role: "assistant", ...scoped(scope) },
      { ...event, messageId: text.current },
    ];
  };
}

/**
 * The ingress of one remote run: each SSE event is parsed
 * and validated (@ag-ui/core EventSchemas), dropped if the type is unsupported, expanded
 * (transformChunks) and checked in order (verifyEvents) by one instance for the whole run, then
 * rebuilt from the fields OwnBot keeps, so nothing the remote added rides along. The remote's
 * RUN_STARTED is swallowed (the executor sent OwnBot's); its RUN_FINISHED is rewritten with OwnBot's
 * ids; its RUN_ERROR becomes the outcome, for the runtime to report. Pure: no I/O.
 */
export function createIngress(ids: { threadId: string; runId: string }, wireIds?: typeof ids): Ingress {
  const reasoning = createReasoningGate();
  const segments = createTextSegments();
  const input = new Subject<BaseEvent>();
  let verified: BaseEvent[] = [];
  let refused: unknown = null;
  input.pipe(transformChunks(), verifyEvents()).subscribe({
    next: (event) => verified.push(event),
    error: (error: unknown) => (refused = error),
  });

  let started = false;
  let modern = false;
  let canDispatchHostTools = true;
  let outcome: IngressOutcome = { kind: "open" };
  let usage: TokenUsage[] | null = null;
  const toolCalls = new Set<string>();
  /** The tool messages of the stream: its TOOL_CALL_RESULTs and its snapshots' tool messages. */
  const toolMessages = new Set<string>();
  const dropped = new Map<string, number>();
  const drop = (type: string) => dropped.set(type, (dropped.get(type) ?? 0) + 1);
  const readUsage = (event: Fields) => (event.usage as Fields[] | undefined)?.map((entry) =>
    pick(entry, ["provider", "model", "inputTokens", "outputTokens", "totalTokens", "reasoningTokens",
      "cachedInputTokens", ...(modern ? ["cacheWriteInputTokens"] : [])]) as TokenUsage) ?? null;
  const toolContent = (content: string | ContentPart[]) => {
    if (contentHasMedia(content)) drop("tool_result_media");
    return contentToText(content);
  };
  const recognizedMembers = (members: unknown[], keep: (member: unknown) => boolean) => members.filter((member) => {
    if (keep(member)) return true;
    drop("unknown_union_member");
    return false;
  });
  const stripMediaUnions = (content: unknown) => Array.isArray(content) ? recognizedMembers(content, (part) =>
    !unknownField(part, "type", CONTENT_TYPES) &&
    !(part && typeof part === "object" && "source" in part && unknownField(part.source, "type", CONTENT_SOURCES))) : content;
  const stripUnknownUnions = (fields: Fields) => {
    const type = fields.type;
    if ((type === EventType.TEXT_MESSAGE_START || type === EventType.TEXT_MESSAGE_CHUNK) && unknownField(fields, "role", TEXT_ROLES)) {
      delete fields.role;
      drop("unknown_union_member");
    }
    if (type === EventType.RUN_FINISHED && unknownField(fields.outcome, "type", ["success", "interrupt", "cancelled"])) {
      delete fields.outcome;
      canDispatchHostTools = false;
      drop("unknown_union_member");
    }
    if (type === EventType.SUBAGENT_FINISHED && unknownField(fields.outcome, "type", ["success", "suspended"])) {
      delete fields.outcome;
      drop("unknown_union_member");
    }
    if (type === EventType.TOOL_CALL_RESULT) fields.content = stripMediaUnions(fields.content);
    if (type === EventType.MESSAGES_SNAPSHOT && Array.isArray(fields.messages)) {
      fields.messages = recognizedMembers(fields.messages, (message) => !unknownField(message, "role", MESSAGE_ROLES)).map((message) => {
        if (!message || typeof message !== "object") return message;
        const fields = message as Fields;
        return fields.role === "tool" || fields.role === "user" ? { ...fields, content: stripMediaUnions(fields.content) } : message;
      });
    }
  };

  /**
   * Feeds one event through transformChunks and verifyEvents (synchronous); the frames they let
   * out. A message or tool call the stream leaves open stays open: the executor closes it when it
   * ends the run.
   */
  const verify = (event: BaseEvent): BaseEvent[] => {
    verified = [];
    input.next(event);
    if (refused) throw new IngressError("out_of_order");
    return verified;
  };

  const interruptOf = (raw: Fields): Fields => {
    const toolCallId = raw.toolCallId as string | undefined;
    if (raw.reason !== "tool_call" || toolCallId === undefined || !isApprovalSchema(raw.responseSchema)) {
      throw new IngressError("unsupported_interrupt");
    }
    if (!toolCalls.has(toolCallId)) throw new IngressError("unknown_tool_call");
    return {
      ...pick(raw, ["id", "reason", "toolCallId", "expiresAt", "subagentRunId"]),
      ...(typeof raw.message === "string" ? { message: cut(raw.message, REMOTE_TEXT_MAX_LENGTH) } : {}),
    };
  };

  /** A snapshot message OwnBot may keep (assistant or tool), rebuilt; null for any other role. */
  const snapshotMessageOf = (raw: Fields): Fields | null => {
    if (raw.role === "assistant") {
      const calls = Array.isArray(raw.toolCalls) ? (raw.toolCalls as Fields[]) : undefined;
      return {
        ...pick(raw, ["id", "role", "content", "subagentRunId"]),
        ...(calls
          ? {
              toolCalls: calls.map((call) => {
                const fn = call.function as Fields;
                return { id: call.id, type: "function", function: { name: cut(fn.name as string, REMOTE_NAME_MAX_LENGTH), arguments: fn.arguments } };
              }),
            }
          : {}),
      };
    }
    if (raw.role === "tool") return {
      ...pick(raw, ["id", "role", "toolCallId", "error", "subagentRunId"]),
      content: toolContent(raw.content as string | ContentPart[]),
    };
    return null;
  };

  /** The frame OwnBot keeps of a verified event; null when it goes no further. */
  const rebuild = (event: Fields): BaseEvent | null => {
    const type = event.type as string;
    const frame = (fields: Fields) => ({ type, ...(type.startsWith("REASONING_") ? pick(event, ["timestamp"]) : {}),
      ...(type === EventType.REASONING_MESSAGE_END ? { metadata: { ownbot: (event.metadata as { ownbot: unknown }).ownbot } } : {}), ...fields }) as BaseEvent;
    switch (type) {
      case EventType.RUN_STARTED:
        started = true;
        return null;
      case EventType.RUN_FINISHED: {
        outcome = { kind: "finished" };
        usage = readUsage(event);
        const result = event.outcome as Fields | undefined;
        if (result?.type === "interrupt") {
          const interrupts = result.interrupts as Fields[];
          if (interrupts.length > REMOTE_MAX_INTERRUPTS) throw new IngressError("unsupported_interrupt");
          return frame({ ...ids, outcome: { type: "interrupt", interrupts: interrupts.map(interruptOf) } });
        }
        if (result?.type === "cancelled") return frame({ ...ids, outcome: { type: "cancelled" } });
        return frame({ ...ids, outcome: { type: "success", ...pick(result ?? {}, ["pendingToolCallIds"]) } });
      }
      case EventType.RUN_ERROR:
        outcome = {
          kind: "remote_error",
          code: remoteModelErrorCode(event.code),
        };
        usage = readUsage(event);
        return null;
      case EventType.TEXT_MESSAGE_START:
        if (event.role !== undefined && event.role !== "assistant") throw new IngressError("role_not_allowed");
        return frame({ ...pick(event, ["messageId", "subagentRunId"]), role: "assistant" });
      case EventType.TEXT_MESSAGE_CONTENT:
      case EventType.REASONING_MESSAGE_CONTENT:
        return frame(pick(event, ["messageId", "delta", "subagentRunId"]));
      case EventType.TEXT_MESSAGE_END:
      case EventType.REASONING_START:
      case EventType.REASONING_MESSAGE_END:
      case EventType.REASONING_END:
        return frame(pick(event, ["messageId", "subagentRunId"]));
      case EventType.REASONING_MESSAGE_START:
        return frame({ ...pick(event, ["messageId", "subagentRunId"]), role: "reasoning" });
      case EventType.TOOL_CALL_START:
        toolCalls.add(event.toolCallId as string);
        return frame({
          ...pick(event, ["toolCallId", "parentMessageId", "subagentRunId"]),
          toolCallName: cut(event.toolCallName as string, REMOTE_NAME_MAX_LENGTH),
        });
      case EventType.TOOL_CALL_ARGS:
        return frame(pick(event, ["toolCallId", "delta", "subagentRunId"]));
      case EventType.TOOL_CALL_END:
        return frame(pick(event, ["toolCallId", "subagentRunId"]));
      case EventType.TOOL_CALL_RESULT:
        toolMessages.add(event.messageId as string);
        return frame({ ...pick(event, ["messageId", "toolCallId", "subagentRunId"]),
          content: toolContent(event.content as string | ContentPart[]), role: "tool" });
      case EventType.SUBAGENT_STARTED:
        return frame({
          ...pick(event, ["subagentRunId", "parentSubagentRunId", "parentToolCallId", "parentMessageId"]),
          name: cut(event.name as string, REMOTE_NAME_MAX_LENGTH),
          ...(typeof event.description === "string" ? { description: cut(event.description, REMOTE_TEXT_MAX_LENGTH) } : {}),
        });
      case EventType.SUBAGENT_FINISHED:
        return frame({
          ...pick(event, ["subagentRunId", "outcome"]),
          ...(typeof event.result === "string" ? { result: cut(redactCliOutput(event.result), REMOTE_TEXT_MAX_LENGTH) } : {}),
        });
      case EventType.SUBAGENT_ERROR:
        return frame({
          subagentRunId: event.subagentRunId,
          message: cut(event.message as string, REMOTE_TEXT_MAX_LENGTH),
          ...(typeof event.code === "string" ? { code: cut(event.code, REMOTE_NAME_MAX_LENGTH) } : {}),
        });
      case EventType.MESSAGES_SNAPSHOT: {
        // Only what an agent writes; which of those this run may write is the executor's call.
        const messages = (event.messages as Fields[]).map(snapshotMessageOf).filter((message) => message !== null);
        if (messages.length === 0) {
          drop(type);
          return null;
        }
        // An agent may announce a call only here (ag-ui-langgraph does for a call that stops to
        // ask): an interrupt may name it. Whether the run keeps the message holding it is the
        // executor's call, and an interrupt about a call it dropped fails the run there.
        for (const message of messages) {
          for (const call of (message.toolCalls as Fields[] | undefined) ?? []) toolCalls.add(call.id as string);
          if (message.role === "tool") toolMessages.add(message.id as string);
        }
        return frame({ messages });
      }
      case EventType.REASONING_ENCRYPTED_VALUE:
        // accept() let only a tool call or tool message of the stream through, already rebuilt; the
        // executor checks it against the run and the size cap, and stamps who it came from.
        return frame(pick(event, ["subtype", "entityId", "encryptedValue"]));
      default:
        // A type verifyEvents let through that OwnBot does not keep.
        drop(type);
        return null;
    }
  };

  /**
   * Whether an encrypted value is provider state OwnBot keeps: about a tool call the stream started
   * or listed in a snapshot, or a tool message it sent. One about an assistant or reasoning message,
   * or an entity it never sent, is dropped here, before verifyEvents could fail the run on it.
   */
  const isProviderState = (event: BaseEvent): boolean => {
    const { subtype, entityId } = event as unknown as Fields;
    if (typeof entityId !== "string") return false;
    return subtype === "tool-call" ? toolCalls.has(entityId) : subtype === "message" && toolMessages.has(entityId);
  };

  const out = (events: BaseEvent[]): BaseEvent[] => {
    const frames: BaseEvent[] = [];
    for (const event of events) {
      if (outcome.kind !== "open") {
        drop("after_terminal");
        continue;
      }
      for (const segment of segments(event as unknown as Fields)) {
        const frame = rebuild(segment);
        if (frame) frames.push(frame);
      }
    }
    return frames;
  };

  return {
    accept(data) {
      if (outcome.kind !== "open" && !(modern && outcome.kind === "finished")) {
        drop("after_terminal");
        return [];
      }
      let raw: unknown;
      try {
        raw = JSON.parse(data);
      } catch {
        throw new IngressError("invalid_json");
      }
      if (!raw || typeof raw !== "object" || !("type" in raw) || typeof raw.type !== "string") {
        throw new IngressError("invalid_event");
      }
      const fields = raw as Fields;
      if (outcome.kind === "finished") {
        if (fields.type !== EventType.RUN_ERROR) throw new IngressError("out_of_order");
        const late = EventSchema.safeParse(fields);
        if (!late.success) throw new IngressError("invalid_event");
        rebuild(late.data);
        return [];
      }
      if (fields.type === EventType.RUN_STARTED && fields.protocolVersion !== undefined) {
        if (typeof fields.protocolVersion !== "string" || !/^(?:1\.(0|[1-9]\d*)|0\.\d+(?:\.\d+)?)$/.test(fields.protocolVersion)) {
          throw new IngressError("invalid_event");
        }
        modern = fields.protocolVersion.startsWith("1.");
      }
      if (modern && wireIds && (fields.type === EventType.RUN_STARTED || fields.type === EventType.RUN_FINISHED)
        && (fields.threadId !== wireIds.threadId || fields.runId !== wireIds.runId)) {
        throw new IngressError("wire_id_mismatch");
      }
      if (isNativeA2uiActivity(raw)) {
        if (!started) {
          drop(raw.type);
          return [];
        }
        // The frame gate validates the entire payload. A malformed surface must not fail the
        // run or claim a message ID in the AG-UI sequence verifier.
        return [{ type: raw.type, ...pick(raw, ["activityType", "messageId", "replace", "content", "patch"]) } as BaseEvent];
      }
      // A remote agent's plan (AG-UI PLAN activity). The frame gate checks it is a whole, valid snapshot.
      if (raw.type === EventType.ACTIVITY_SNAPSHOT && (raw as Fields).activityType === PLAN_ACTIVITY) {
        if (!started || typeof (raw as Fields).messageId !== "string") {
          drop(raw.type);
          return [];
        }
        return [{ type: raw.type, ...pick(raw, ["activityType", "messageId", "replace", "content"]) } as BaseEvent];
      }
      if (LEGACY_THINKING_TYPES.has(raw.type) || (!modern && raw.type === EventType.RAW)) {
        drop(raw.type);
        return [];
      }
      if (!KNOWN_TYPES.has(raw.type) && modern) {
        drop("unknown_event");
        return [];
      }
      if (modern) {
        if (raw.type === EventType.REASONING_ENCRYPTED_VALUE && unknownField(fields, "subtype", ["tool-call", "message"])) {
          drop("unknown_union_member");
          return [];
        }
        stripUnknownUnions(fields);
      }
      if (!modern) {
        // These fields were opaque or more permissive in 0.x and are never relayed.
        if (typeof fields.timestamp === "number") delete fields.timestamp;
        if (fields.rawEvent === null) delete fields.rawEvent;
        if (fields.result === null) delete fields.result;
        if (raw.type === EventType.RUN_STARTED && fields.input !== undefined) {
          const echoed = RunSubmissionSchema.safeParse(fields.input);
          if (!echoed.success) throw new IngressError("invalid_event");
          delete fields.input;
        }
        if (raw.type === EventType.STATE_DELTA && Array.isArray(fields.delta)) fields.delta = [];
        if (raw.type === EventType.ACTIVITY_DELTA && Array.isArray(fields.patch)) fields.patch = [];
        if (raw.type === EventType.STATE_SNAPSHOT && fields.snapshot === undefined) fields.snapshot = null;
        if (raw.type === EventType.CUSTOM && fields.value === undefined) fields.value = null;
        if (Array.isArray(fields.usage) && (raw.type === EventType.RUN_FINISHED || raw.type === EventType.RUN_ERROR)) {
          fields.usage = fields.usage.map((entry) => entry && typeof entry === "object" && !Array.isArray(entry)
            ? { ...entry, cacheWriteInputTokens: undefined } : entry);
        }
        if ((raw.type === EventType.TOOL_CALL_START || raw.type === EventType.TOOL_CALL_CHUNK) && fields.parentMessageId === null) {
          delete fields.parentMessageId;
        }
        if (raw.type === EventType.RUN_FINISHED && fields.outcome === null) delete fields.outcome;
        if (raw.type === EventType.RUN_FINISHED && fields.outcome && typeof fields.outcome === "object") {
          const result = fields.outcome as Fields;
          if (result.type === "cancelled" || Object.keys(result).some((key) =>
            key !== "type" && !(key === "interrupts" && result.type === "interrupt"))) throw new IngressError("invalid_event");
        }
        if ((raw.type === EventType.TOOL_CALL_RESULT && Array.isArray(fields.content)) ||
          (raw.type === EventType.MESSAGES_SNAPSHOT && Array.isArray(fields.messages) &&
            fields.messages.some((message) => message?.role === "tool" && Array.isArray(message.content)))) {
          throw new IngressError("invalid_event");
        }
      }
      const parsed = EventSchema.safeParse(fields);
      if (!parsed.success) throw new IngressError("invalid_event");
      let event = parsed.data as BaseEvent;
      if (DROPPED_TYPES.has(event.type) || (event.type === EventType.REASONING_ENCRYPTED_VALUE && !isProviderState(event))) {
        drop(event.type);
        return [];
      }
      // Checked as it goes out: a subagentRunId it claims is not kept, so it is not verified either.
      if (event.type === EventType.REASONING_ENCRYPTED_VALUE) {
        event = { type: event.type, ...pick(event as unknown as Fields, ["subtype", "entityId", "encryptedValue"]) } as BaseEvent;
      }
      // verifyEvents lets a run start again after its terminal; a remote gets one run.
      if (event.type === EventType.RUN_STARTED && started) throw new IngressError("second_run");
      try {
        return reasoning(event).flatMap((frame) => out(verify(frame as BaseEvent)));
      } catch (error) {
        if (error instanceof ReasoningSequenceError) throw new IngressError("out_of_order");
        throw error;
      }
    },
    get outcome() {
      return outcome;
    },
    get usage() {
      return usage;
    },
    get modern() {
      return modern;
    },
    get canDispatchHostTools() {
      return canDispatchHostTools;
    },
    dropped,
  };
}

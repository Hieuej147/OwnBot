import {
  A2UI_ACTIVITY,
  canReplaceA2uiSurface, readA2uiActivity,
  MESSAGE_ATTACHMENTS_EVENT,
  MESSAGE_LINKED_EVENT,
  THREAD_MARKED_UNREAD_EVENT,
  THREAD_REPLY_EVENT,
  BotMessageOriginSchema,
  AttachmentsSchema,
  SANDBOX_COMMAND_ACTIVITY,
  SandboxCommandActivitySchema,
  PLAN_ACTIVITY,
  PlanActivitySchema,
  type PlanActivity,
  type StoredActivity,
  type StoredProviderState,
  applySandboxCommandPatch,
} from "@ownbot/contracts";
import {
  MESSAGE_ROLES,
  type MessageContentFields,
  type MessageRole,
  readMessageContent,
  readProviderState,
  toMessageContent,
} from "./message.ts";

/** One row of a thread's event log, in seq order. */
export interface StoredEvent {
  seq: number;
  type: string;
  payload: unknown;
  runId: string | null;
  createdAt: Date;
}

/** A message rebuilt from the log; its content fields mean what they mean on a messages row. */
export interface ProjectedMessage extends MessageContentFields {
  id: string;
  role: MessageRole;
  /** The run that produced the message; null for user messages (messages.run_id is null for them). */
  runId: string | null;
  parentId: string | null;
  /** created_at of the event that opened the message. */
  createdAt: Date;
}

/** Text of an AG-UI message content: a string, or the text parts of an input content array. */
function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let text = "";
  for (const part of content) {
    if (part && typeof part === "object" && (part as { type?: unknown }).type === "text") {
      const value = (part as { text?: unknown }).text;
      if (typeof value === "string") text += value;
    }
  }
  return text;
}

function field(payload: unknown, name: string): unknown {
  return payload && typeof payload === "object" ? (payload as Record<string, unknown>)[name] : undefined;
}

function stringField(payload: unknown, name: string): string | undefined {
  const value = field(payload, name);
  return typeof value === "string" ? value : undefined;
}

/** A reasoning frame's server stamp; the time it was stored when it has none. */
function timestampOf(payload: unknown, stored: Date): number {
  const value = field(payload, "timestamp");
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : stored.getTime();
}

/** The content fields of an AG-UI message (MESSAGES_SNAPSHOT), as its messages row holds them. */
function snapshotContent(role: MessageRole, message: unknown): MessageContentFields {
  if (role === "tool") {
    return readMessageContent({
      toolCallId: field(message, "toolCallId"),
      content: field(message, "content"),
      error: field(message, "error"),
    });
  }
  return readMessageContent({
    text: contentText(field(message, "content")),
    ...(role === "assistant" ? { toolCalls: field(message, "toolCalls") } : {}),
  });
}

/** OwnBot's error text for a tool result: TOOL_CALL_RESULT has no error field in AG-UI 0.0.59. */
function toolResultError(payload: unknown): string | undefined {
  return stringField(field(field(payload, "metadata"), "ownbot"), "error");
}

/** A lane is the producer a TEXT_MESSAGE_CHUNK stream belongs to: the run itself or one subagent. */
const laneOf = (payload: unknown): string => stringField(payload, "subagentRunId") ?? "";

/**
 * How an event ends chunk streams, as in transformChunks: a run-level event ends every lane's, a
 * lane-neutral one none, any other event the stream of its own lane.
 */
const RUN_LEVEL_TYPES: ReadonlySet<string> = new Set([
  "RUN_STARTED",
  "RUN_FINISHED",
  "RUN_ERROR",
  "MESSAGES_SNAPSHOT",
]);
const LANE_NEUTRAL_TYPES: ReadonlySet<string> = new Set([
  "RAW",
  "ACTIVITY_SNAPSHOT",
  "ACTIVITY_DELTA",
  "REASONING_ENCRYPTED_VALUE",
  "SUBAGENT_STARTED",
  THREAD_REPLY_EVENT,
  THREAD_MARKED_UNREAD_EVENT,
]);

function projectionState() {
  return {
    byId: new Map<string, ProjectedMessage>(),
    // A snapshot can replace the calls in a message; check the owner on use.
    toolCallOwners: new Map<string, ProjectedMessage>(),
    chunkLanes: new Map<string, string>(),
    reasoningSpans: new Map<string, { lane: string; messageId?: string }>(),
    // Sandbox command activities are also indexed by the call whose result takes them.
    activities: new Map<string, StoredActivity>(),
    activityOfCall: new Map<string, string>(),
    // The latest PLAN snapshot of each run; it goes on the run's first assistant message.
    plans: new Map<string, PlanActivity>(),
  };
}

/**
 * Rebuilds a thread's messages from its event log (rows in seq order). Pure: the caller loads the
 * rows, scoped to a thread the actor owns.
 *
 * AG-UI rows: RUN_STARTED.input.messages are the user messages the run
 * accepted; TEXT_MESSAGE_START opens, TEXT_MESSAGE_CONTENT appends, TEXT_MESSAGE_END closes;
 * TEXT_MESSAGE_CHUNK is read as @ag-ui/client transformChunks expands it; MESSAGES_SNAPSHOT
 * replaces the messages it names and adds the others; ownbot.message.linked sets the parent.
 * Tool calls follow the @ag-ui/client reducer (apply/default.ts): TOOL_CALL_START adds a call to
 * the assistant message parentMessageId names, opening one (keyed by parentMessageId, or by the
 * tool call id when there is none or it names a non-assistant message) when needed, and is a no-op
 * for a call already seen; TOOL_CALL_ARGS appends to the call's arguments; TOOL_CALL_RESULT opens
 * the tool message (its error from metadata.ownbot.error). A message opened with a subagentRunId
 * keeps it (written inside that subagent). SUBAGENT_STARTED with a parentToolCallId adds the
 * subagent, running, to the message holding that call; SUBAGENT_FINISHED marks it completed (or
 * suspended), SUBAGENT_ERROR failed; a subagent with no parent call is not listed anywhere (its
 * messages still carry its id). REASONING_ENCRYPTED_VALUE about a call (subtype tool-call) or a tool
 * message (subtype message) sets its provider state when metadata.ownbot.source is well-formed.
 * Visible reasoning is opened in seq order, updated by CONTENT and finalized by MESSAGE_END;
 * its timing and server flags stay separate from provider state. A sandbox.command ACTIVITY_SNAPSHOT
 * (contracts activity.ts) and its ACTIVITY_DELTA patches (one skipped whole when it does not apply)
 * go on the tool message of the call it names, once its TOOL_CALL_RESULT opens it. Other state is
 * not projected.
 *
 * Legacy rows (lower.dot, frozen): thread.message.created opens; thread.progress appends, and opens
 * an assistant message for an id it has not seen (runs from before the fix in 38254a8 logged no
 * thread.message.created). Legacy user messages were never logged and cannot be rebuilt; legacy
 * parents only exist in messages.parent_id (backfill).
 *
 * Messages come out in the order the log opened them; an id is opened once.
 */
export function projectMessages(events: readonly StoredEvent[]): ProjectedMessage[] {
  const state = projectionState();
  applyMessageEvents(events, state);
  return [...state.byId.values()];
}

function applyMessageEvents(events: readonly StoredEvent[], state: ReturnType<typeof projectionState>): void {
  const { byId, toolCallOwners, chunkLanes, reasoningSpans, activities, activityOfCall, plans } = state;

  const open =(message: ProjectedMessage): ProjectedMessage => {
    const existing = byId.get(message.id);
    if (existing) return existing;
    byId.set(message.id, message);
    return message;
  };

  const assistant = (event: StoredEvent, id: string, extra: Partial<ProjectedMessage> = {}) =>
    open({
      id,
      role: "assistant",
      text: "",
      runId: event.runId,
      parentId: null,
      createdAt: event.createdAt,
      ...extra,
    });

  const append = (event: StoredEvent, id: string, delta: unknown): void => {
    if (typeof delta !== "string") return;
    assistant(event, id).text += delta;
  };

  const setContent = (message: ProjectedMessage, fields: MessageContentFields): void => {
    delete message.toolCalls;
    delete message.toolCallId;
    delete message.toolContent;
    delete message.toolError;
    delete message.activity;
    Object.assign(message, fields);
    for (const call of fields.toolCalls ?? []) toolCallOwners.set(call.id, message);
  };

  const toolCall = (id: string) => {
    const owner = toolCallOwners.get(id);
    return owner?.toolCalls?.find((call) => call.id === id);
  };

  /** The listing of a subagent, on the message holding its parent call. */
  const subagentOf = (payload: unknown) => {
    const id = stringField(payload, "subagentRunId");
    if (id === undefined) return undefined;
    for (const message of byId.values()) {
      const found = message.subagents?.find((subagent) => subagent.subagentRunId === id);
      if (found) return found;
    }
    return undefined;
  };

  for (const event of events) {
    const { payload } = event;

    if (event.type === "TEXT_MESSAGE_CHUNK") {
      const lane = laneOf(payload);
      const messageId = stringField(payload, "messageId");
      const pending = chunkLanes.get(lane);
      let id = pending;
      if (messageId !== undefined && messageId !== pending) {
        id = messageId;
        chunkLanes.set(lane, id);
        const role = stringField(payload, "role") ?? "assistant";
        const subagentRunId = stringField(payload, "subagentRunId");
        if (MESSAGE_ROLES.has(role)) {
          assistant(event, id, {
            role: role as MessageRole,
            ...(subagentRunId !== undefined ? { subagentRunId } : {}),
          });
        }
      }
      // A first chunk without a messageId is malformed (transformChunks throws): nothing to extend.
      if (id !== undefined && byId.has(id)) append(event, id, field(payload, "delta"));
      continue;
    }
    if (RUN_LEVEL_TYPES.has(event.type)) chunkLanes.clear();
    else if (!LANE_NEUTRAL_TYPES.has(event.type)) chunkLanes.delete(laneOf(payload));

    switch (event.type) {
      case "REASONING_START": {
        const id = stringField(payload, "messageId");
        if (id !== undefined) reasoningSpans.set(id, { lane: laneOf(payload) });
        break;
      }
      case "REASONING_MESSAGE_START": {
        const id = stringField(payload, "messageId");
        if (id === undefined) break;
        const span = reasoningSpans.get(id) ?? [...reasoningSpans.values()].reverse().find((s) => s.lane === laneOf(payload) && s.messageId === undefined);
        // The executor stores a row for every MESSAGE_START it writes: one is projected even when
        // its span or timestamp is missing from the log (timed by when the frame was stored).
        const spanId = span ? [...reasoningSpans].find(([, entry]) => entry === span)![0] : id;
        if (span) span.messageId = id;
        const startedAt = timestampOf(payload, event.createdAt);
        const subagentRunId = stringField(payload, "subagentRunId");
        open({ id, role: "reasoning", text: "", runId: event.runId, parentId: null, createdAt: event.createdAt,
          reasoning: { startedAt, endedAt: startedAt, spanId, truncated: false, interrupted: true },
          ...(subagentRunId !== undefined ? { subagentRunId } : {}),
        });
        break;
      }
      case "REASONING_MESSAGE_CONTENT": {
        const message = byId.get(stringField(payload, "messageId") ?? "");
        const delta = stringField(payload, "delta");
        if (message?.role === "reasoning" && delta !== undefined) message.text += delta;
        break;
      }
      case "REASONING_MESSAGE_END": {
        const id = stringField(payload, "messageId");
        const message = byId.get(id ?? "");
        const meta = field(field(payload, "metadata"), "ownbot");
        if (message?.reasoning) {
          message.reasoning = { ...message.reasoning, endedAt: timestampOf(payload, event.createdAt),
            truncated: field(meta, "truncated") === true, interrupted: field(meta, "interrupted") === true };
          const span = reasoningSpans.get(message.reasoning.spanId);
          if (span && span.messageId === id) delete span.messageId;
        }
        break;
      }
      case "REASONING_END":
        reasoningSpans.delete(stringField(payload, "messageId") ?? "");
        break;
      case "RUN_STARTED": {
        const messages = field(field(payload, "input"), "messages");
        if (!Array.isArray(messages)) break;
        for (const message of messages) {
          const id = stringField(message, "id");
          if (id === undefined || field(message, "role") !== "user") continue;
          const botMessage = BotMessageOriginSchema.safeParse(field(message, "botMessage"));
          const attachments = AttachmentsSchema.safeParse(field(message, "attachments"));
          open({
            id,
            role: "user",
            text: contentText(field(message, "content")),
            ...(botMessage.success ? { botMessage: botMessage.data } : {}),
            ...(attachments.success ? { attachments: attachments.data } : {}),
            ...(field(message, "setup") === true ? { setup: true as const } : {}),
            ...(field(message, "voice") === true ? { voice: true as const } : {}),
            runId: null,
            parentId: null,
            createdAt: event.createdAt,
          });
        }
        break;
      }
      case "TEXT_MESSAGE_START": {
        const id = stringField(payload, "messageId");
        if (id === undefined) break;
        const role = stringField(payload, "role") ?? "assistant";
        const subagentRunId = stringField(payload, "subagentRunId");
        if (!MESSAGE_ROLES.has(role) || role === "reasoning") break;
        assistant(event, id, {
          role: role as MessageRole,
          ...(subagentRunId !== undefined ? { subagentRunId } : {}),
        });
        break;
      }
      case "TEXT_MESSAGE_CONTENT": {
        const id = stringField(payload, "messageId");
        if (id !== undefined) append(event, id, field(payload, "delta"));
        break;
      }
      case "MESSAGES_SNAPSHOT": {
        const messages = field(payload, "messages");
        if (!Array.isArray(messages)) break;
        for (const message of messages) {
          const id = stringField(message, "id");
          const role = stringField(message, "role");
          if (id === undefined || role === undefined || !MESSAGE_ROLES.has(role) || role === "reasoning") continue;
          const subagentRunId = stringField(message, "subagentRunId");
          const projected = open({
            id,
            role: role as MessageRole,
            text: "",
            runId: role === "user" ? null : event.runId,
            parentId: null,
            ...(subagentRunId !== undefined ? { subagentRunId } : {}),
            createdAt: event.createdAt,
          });
          projected.role = role as MessageRole;
          if (subagentRunId !== undefined) projected.subagentRunId = subagentRunId;
          setContent(projected, snapshotContent(role as MessageRole, message));
        }
        break;
      }
      case "TOOL_CALL_START": {
        const id = stringField(payload, "toolCallId");
        const name = stringField(payload, "toolCallName");
        if (id === undefined || name === undefined) break;
        const existing = toolCall(id);
        if (existing) {
          existing.function.name = name;
          break;
        }
        const parentId = stringField(payload, "parentMessageId");
        const parent = parentId === undefined ? undefined : byId.get(parentId);
        const ownerId = parentId === undefined || (parent && parent.role !== "assistant") ? id : parentId;
        const subagentRunId = stringField(payload, "subagentRunId");
        const owner = assistant(event, ownerId, subagentRunId !== undefined ? { subagentRunId } : {});
        owner.toolCalls ??= [];
        owner.toolCalls.push({ id, type: "function", function: { name, arguments: "" } });
        toolCallOwners.set(id, owner);
        break;
      }
      case "TOOL_CALL_ARGS": {
        const call = toolCall(stringField(payload, "toolCallId") ?? "");
        const delta = field(payload, "delta");
        if (call && typeof delta === "string") call.function.arguments += delta;
        break;
      }
      case "TOOL_CALL_RESULT": {
        const id = stringField(payload, "messageId");
        const toolCallId = stringField(payload, "toolCallId");
        const content = stringField(payload, "content");
        if (id === undefined || toolCallId === undefined || content === undefined) break;
        const subagentRunId = stringField(payload, "subagentRunId");
        const error = toolResultError(payload);
        const activityId = activityOfCall.get(toolCallId);
        const activity = activityId === undefined ? undefined : activities.get(activityId);
        open({
          id,
          role: "tool",
          text: "",
          toolCallId,
          toolContent: content,
          ...(error !== undefined ? { toolError: error } : {}),
          ...(activity !== undefined ? { activity } : {}),
          runId: event.runId,
          parentId: null,
          ...(subagentRunId !== undefined ? { subagentRunId } : {}),
          createdAt: event.createdAt,
        });
        break;
      }
      case "ACTIVITY_SNAPSHOT": {
        if (stringField(payload, "activityType") === PLAN_ACTIVITY) {
          const plan = PlanActivitySchema.safeParse(field(payload, "content"));
          if (plan.success && event.runId !== null && stringField(payload, "subagentRunId") === undefined) plans.set(event.runId, plan.data);
          break;
        }
        if (stringField(payload, "activityType") === A2UI_ACTIVITY) {
          const surface = readA2uiActivity({
            activityType: A2UI_ACTIVITY, messageId: field(payload, "messageId"),
            replace: field(payload, "replace"), content: field(payload, "content"),
          });
          if (!surface) break;
          const mutation = "mutationToolCallId" in surface ? surface.mutationToolCallId : undefined;
          const callId = mutation ?? surface.toolCallId;
          if (toolCallOwners.get(callId)?.runId !== event.runId || !toolCall(callId)) break;
          const anchor = toolCallOwners.get(surface.toolCallId);
          if (anchor?.id !== surface.anchorMessageId) break;
          anchor.surfaces ??= [];
          const index = anchor.surfaces.findIndex(({ surfaceId }) => surfaceId === surface.surfaceId);
          const previous = anchor.surfaces[index];
          if (mutation && previous && canReplaceA2uiSurface(previous, surface)) anchor.surfaces[index] = surface;
          if (!mutation && !previous) anchor.surfaces.push(surface);
          break;
        }
        // A sandbox.command activity (contracts activity.ts) goes on the result of its call: the
        // executor sends its TOOL_CALL_RESULT after the activity, in the same run.
        const messageId = stringField(payload, "messageId");
        const content = SandboxCommandActivitySchema.safeParse(field(payload, "content"));
        if (messageId === undefined || stringField(payload, "activityType") !== SANDBOX_COMMAND_ACTIVITY || !content.success) break;
        if (activities.has(messageId) && field(payload, "replace") === false) break;
        activities.set(messageId, { messageId, activityType: SANDBOX_COMMAND_ACTIVITY, content: content.data });
        activityOfCall.set(content.data.toolCallId, messageId);
        break;
      }
      case "ACTIVITY_DELTA": {
        const activity = activities.get(stringField(payload, "messageId") ?? "");
        const next = activity ? applySandboxCommandPatch(activity.content, field(payload, "patch")) : null;
        if (activity && next) activity.content = next;
        break;
      }
      case "SUBAGENT_STARTED": {
        const subagentRunId = stringField(payload, "subagentRunId");
        const parentToolCallId = stringField(payload, "parentToolCallId");
        const owner = parentToolCallId === undefined ? undefined : toolCallOwners.get(parentToolCallId);
        if (subagentRunId === undefined || parentToolCallId === undefined || !owner || subagentOf(payload)) break;
        const parentSubagentRunId = stringField(payload, "parentSubagentRunId");
        const description = stringField(payload, "description");
        owner.subagents ??= [];
        owner.subagents.push({
          subagentRunId,
          name: stringField(payload, "name") ?? "",
          ...(description !== undefined ? { description } : {}),
          parentToolCallId,
          ...(parentSubagentRunId !== undefined ? { parentSubagentRunId } : {}),
          status: "running",
        });
        break;
      }
      case "SUBAGENT_FINISHED": {
        const subagent = subagentOf(payload);
        if (subagent) {
          subagent.status = stringField(field(payload, "outcome"), "type") === "suspended" ? "suspended" : "completed";
          const result = stringField(payload, "result");
          if (result !== undefined) subagent.result = result;
        }
        break;
      }
      case "SUBAGENT_ERROR": {
        const subagent = subagentOf(payload);
        if (subagent) subagent.status = "failed";
        break;
      }
      case "REASONING_ENCRYPTED_VALUE": {
        // Provider state: on the message holding the call, or on the tool message
        // itself; its source is the one the executor stamped (metadata.ownbot.source). A later
        // value for the same target replaces the earlier one, as the client reducer does.
        const entityId = stringField(payload, "entityId");
        const subtype = stringField(payload, "subtype");
        let owner: ProjectedMessage | undefined;
        if (entityId !== undefined && subtype === "tool-call" && toolCall(entityId)) owner = toolCallOwners.get(entityId);
        const state = readProviderState({
          target: subtype === "tool-call" ? { kind: "tool_call", toolCallId: entityId } : { kind: "message" },
          source: field(field(field(payload, "metadata"), "ownbot"), "source"),
          skillsDigest: field(field(field(payload, "metadata"), "ownbot"), "skillsDigest"),
          value: field(payload, "encryptedValue"),
        });
        if (entityId !== undefined && subtype === "message") {
          const candidate = byId.get(entityId);
          if (candidate?.role === (state?.source.kind === "cli" ? "assistant" : "tool")) owner = candidate;
        }
        if (!owner || !state) break;
        const sameTarget = (entry: StoredProviderState) =>
          entry.target.kind === state.target.kind &&
          (entry.target.kind === "message" || (state.target.kind === "tool_call" && entry.target.toolCallId === state.target.toolCallId));
        owner.providerState = [...(owner.providerState ?? []).filter((entry) => !sameTarget(entry)), state];
        break;
      }
      case "CUSTOM": {
        if (field(payload, "name") !== MESSAGE_ATTACHMENTS_EVENT) break;
        const message = byId.get(stringField(payload, "messageId") ?? "");
        const files = AttachmentsSchema.safeParse(field(payload, "value"));
        if (message?.role === "assistant" && message.runId === event.runId && files.success) message.attachments = files.data;
        break;
      }
      case MESSAGE_LINKED_EVENT: {
        const message = byId.get(stringField(payload, "messageId") ?? "");
        const parentId = field(payload, "parentId");
        if (message && (typeof parentId === "string" || parentId === null)) message.parentId = parentId;
        break;
      }
      case "thread.message.created": {
        const id = stringField(payload, "messageId");
        const role = stringField(payload, "role") ?? "assistant";
        if (id === undefined || !MESSAGE_ROLES.has(role)) break;
        assistant(event, id, {
          role: role as MessageRole,
          runId: stringField(payload, "runId") ?? event.runId,
        });
        break;
      }
      case "thread.progress": {
        const id = stringField(payload, "messageId");
        if (id === undefined) break;
        if (!byId.has(id)) assistant(event, id, { runId: stringField(payload, "runId") ?? event.runId });
        append(event, id, field(payload, "delta"));
        break;
      }
      default:
        break;
    }
  }
  if (plans.size) {
    // Messages come out in open order: the first top-level assistant message of a run takes its plan.
    const anchored = new Set<string>();
    for (const message of byId.values()) {
      if (message.role !== "assistant" || message.runId === null || message.subagentRunId !== undefined || anchored.has(message.runId)) continue;
      const plan = plans.get(message.runId);
      if (!plan) continue;
      anchored.add(message.runId);
      message.plan = plan;
    }
  }
}

/** Reuse one run's projection across writes. Discard speculative state after a rollback. */
export function createRunMessageProjection() {
  let state = projectionState();
  let projectedThrough = 0;
  return (committedThrough: number) => {
    if (projectedThrough > committedThrough) {
      state = projectionState();
      projectedThrough = 0;
    }
    return {
      projectSinceSeq: projectedThrough,
      project(events: readonly StoredEvent[], written: readonly StoredEvent[]) {
        projectedThrough = written.at(-1)?.seq ?? projectedThrough;
        applyMessageEvents(events, state);
        return touchedProjectedContents(state.byId.values(), written);
      },
    };
  };
}

/**
 * The messages.content of each message that the rows `written` touched, from the projection of
 * `runEvents` (all of one run's rows in seq order, `written` included). A row touches the messages
 * it names (messageId, parentMessageId, the ids of a MESSAGES_SNAPSHOT, the entityId of a
 * REASONING_ENCRYPTED_VALUE), the message holding a tool call it names (toolCallId, or that
 * entityId) and the message listing a subagent a SUBAGENT_* row names. User messages are never
 * rewritten: the run only accepted them.
 */
export function touchedMessageContents(
  runEvents: readonly StoredEvent[],
  written: readonly StoredEvent[],
): Array<{ id: string; content: unknown }> {
  return touchedProjectedContents(projectMessages(runEvents), written);
}

function touchedProjectedContents(messages: Iterable<ProjectedMessage>, written: readonly StoredEvent[]) {
  const messageIds = new Set<string>();
  const toolCallIds = new Set<string>();
  const subagentRunIds = new Set<string>();
  const planRuns = new Set<string>();
  for (const event of written) {
    for (const name of ["messageId", "parentMessageId"]) {
      const id = stringField(event.payload, name);
      if (id !== undefined) messageIds.add(id);
    }
    if (event.type === "ACTIVITY_SNAPSHOT" && stringField(event.payload, "activityType") === PLAN_ACTIVITY && event.runId !== null) planRuns.add(event.runId);
    if (event.type === "ACTIVITY_SNAPSHOT" && stringField(event.payload, "activityType") === A2UI_ACTIVITY) {
      const anchor = stringField(field(event.payload, "content"), "anchorMessageId");
      if (anchor !== undefined) messageIds.add(anchor);
    }
    const snapshot = event.type === "MESSAGES_SNAPSHOT" ? field(event.payload, "messages") : undefined;
    for (const message of Array.isArray(snapshot) ? snapshot : []) {
      const id = stringField(message, "id");
      if (id !== undefined) messageIds.add(id);
    }
    const toolCallId = stringField(event.payload, "toolCallId");
    if (toolCallId !== undefined) toolCallIds.add(toolCallId);
    if (event.type === "REASONING_ENCRYPTED_VALUE") {
      const entityId = stringField(event.payload, "entityId");
      const subtype = stringField(event.payload, "subtype");
      if (entityId !== undefined) (subtype === "tool-call" ? toolCallIds : messageIds).add(entityId);
    }
    const subagentRunId = event.type.startsWith("SUBAGENT_") ? stringField(event.payload, "subagentRunId") : undefined;
    if (subagentRunId !== undefined) subagentRunIds.add(subagentRunId);
  }
  return [...messages]
    .filter(
      (message) =>
        message.role !== "user" &&
        (messageIds.has(message.id) || (message.plan !== undefined && message.runId !== null && planRuns.has(message.runId)) ||
          (message.toolCalls ?? []).some((call) => toolCallIds.has(call.id)) ||
          (message.subagents ?? []).some((subagent) => subagentRunIds.has(subagent.subagentRunId))),
    )
    .map((message) => ({ id: message.id, content: toMessageContent(message.role, message) }));
}

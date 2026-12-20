import { ProviderIdSchema, SUBAGENT_STATUSES, type StoredActivity, StoredActivitySchema, type StoredProviderState, type StoredSubagent, type StoredToolCall } from "@ownbot/contracts";
import { AttachmentsSchema, BotMessageOriginSchema, StoredReasoningSchema, type Attachment, type BotMessageOrigin, type StoredReasoning } from "@ownbot/contracts";
import { RichUiSurfaceSchema, type RichUiSurface, SkillDigestSchema, PlanActivitySchema, type PlanActivity } from "@ownbot/contracts";

export type MessageRole = "user" | "assistant" | "system" | "tool" | "reasoning";

export const MESSAGE_ROLES: ReadonlySet<string> = new Set<MessageRole>([
  "user",
  "assistant",
  "system",
  "tool",
  "reasoning",
]);

/** The parts of a messages.content value (contracts message-content.ts), read field by field. */
export interface MessageContentFields {
  reasoning?: StoredReasoning;
  /** `text`, or the whole content of a legacy string row; "" for a tool message. */
  text: string;
  botMessage?: BotMessageOrigin;
  voice?: true;
  attachments?: Attachment[];
  /**
   * User: a setup message OwnBot wrote for the bot (its first-run welcome). The bot reads it like
   * any turn; people never see it (isSetupMessage).
   */
  setup?: true;
  /** Assistant: the tool calls it made. */
  toolCalls?: StoredToolCall[];
  /** Assistant, the first of its run: the latest plan the run showed (AG-UI PLAN activity); shown only, never in a transcript. */
  plan?: PlanActivity;
  /** Assistant: committed rich UI, for display and text fallback. */
  surfaces?: RichUiSurface[];
  /** Tool: the call this result answers, the result, and why it failed. */
  toolCallId?: string;
  toolContent?: string;
  toolError?: string;
  /** Tool: what its call showed while it ran (ACTIVITY_*); shown only, never in a transcript. */
  activity?: StoredActivity;
  /** Written inside this subagent: never part of a transcript. */
  subagentRunId?: string;
  /** Assistant: the subagents its tool calls started. */
  subagents?: StoredSubagent[];
  /**
   * Assistant (its calls) or tool (itself): what a provider or agent asked to get back
   * from the stored row. toAgUiMessage omits it because only the original source may receive it.
   */
  providerState?: StoredProviderState[];
}

const SUBAGENT_STATUS_SET: ReadonlySet<string> = new Set(SUBAGENT_STATUSES);

function isSubagent(value: unknown): value is StoredSubagent {
  if (!isRecord(value)) return false;
  return (
    typeof value.subagentRunId === "string" &&
    typeof value.name === "string" &&
    typeof value.parentToolCallId === "string" &&
    (value.parentSubagentRunId === undefined || typeof value.parentSubagentRunId === "string") &&
    typeof value.status === "string" &&
    SUBAGENT_STATUS_SET.has(value.status)
  );
}

/** Copies only the StoredSubagent fields. */
function copySubagent(subagent: StoredSubagent): StoredSubagent {
  return {
    subagentRunId: subagent.subagentRunId,
    name: subagent.name,
    ...(typeof subagent.description === "string" ? { description: subagent.description } : {}),
    ...(typeof subagent.result === "string" ? { result: subagent.result } : {}),
    parentToolCallId: subagent.parentToolCallId,
    ...(subagent.parentSubagentRunId !== undefined ? { parentSubagentRunId: subagent.parentSubagentRunId } : {}),
    status: subagent.status,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isProviderState(value: unknown): value is StoredProviderState {
  if (!isRecord(value) || typeof value.value !== "string") return false;
  const { target, source } = value;
  const targetOk = isRecord(target) &&
    ((target.kind === "tool_call" && typeof target.toolCallId === "string") || target.kind === "message");
  const sourceOk = isRecord(source) &&
    ((source.kind === "remote" && typeof source.origin === "string") ||
      (source.kind === "cli" && targetOk && target.kind === "message" && ProviderIdSchema.safeParse(source.provider).success) ||
      (source.kind === "local" && typeof source.provider === "string" && typeof source.baseOrigin === "string" &&
        typeof source.model === "string"));
  return targetOk && sourceOk && (value.skillsDigest === undefined ||
    (source.kind === "cli" && SkillDigestSchema.safeParse(value.skillsDigest).success));
}

/** Copies only the StoredProviderState fields. */
function copyProviderState(state: StoredProviderState): StoredProviderState {
  const { target, source } = state;
  return {
    target: target.kind === "tool_call" ? { kind: "tool_call", toolCallId: target.toolCallId } : { kind: "message" },
    source: source.kind === "remote" ? { kind: "remote", origin: source.origin }
      : source.kind === "cli" ? { kind: "cli", provider: source.provider }
        : { kind: "local", provider: source.provider, baseOrigin: source.baseOrigin, model: source.model },
    value: state.value,
    ...(state.skillsDigest ? { skillsDigest: state.skillsDigest } : {}),
  };
}

/** A well-formed StoredProviderState, copied field by field; undefined for anything else. */
export function readProviderState(value: unknown): StoredProviderState | undefined {
  return isProviderState(value) ? copyProviderState(value) : undefined;
}

function isToolCall(value: unknown): value is StoredToolCall {
  if (!isRecord(value) || typeof value.id !== "string" || value.type !== "function") return false;
  const fn = value.function;
  return isRecord(fn) && typeof fn.name === "string" && typeof fn.arguments === "string";
}

/** Copies only the AG-UI ToolCall fields, so nothing else of a payload is carried along. */
export function copyToolCall(call: StoredToolCall): StoredToolCall {
  return {
    id: call.id,
    type: "function",
    function: { name: call.function.name, arguments: call.function.arguments },
  };
}

/**
 * Reads a messages.content value. Fields of the wrong type are left out; tool calls that are not
 * well-formed AG-UI ToolCalls are dropped.
 */
export function readMessageContent(content: unknown): MessageContentFields {
  if (typeof content === "string") return { text: content };
  if (!isRecord(content)) return { text: "" };
  const fields: MessageContentFields = { text: typeof content.text === "string" ? content.text : "" };
  const botMessage = BotMessageOriginSchema.safeParse(content.botMessage);
  if (botMessage.success) fields.botMessage = botMessage.data;
  const attachments = AttachmentsSchema.safeParse(content.attachments);
  if (attachments.success) fields.attachments = attachments.data;
  if (content.setup === true) fields.setup = true;
  if (content.voice === true) fields.voice = true;
  const reasoning = StoredReasoningSchema.safeParse(content);
  if (reasoning.success) fields.reasoning = reasoning.data;
  if (Array.isArray(content.toolCalls)) {
    fields.toolCalls = content.toolCalls.filter(isToolCall).map(copyToolCall);
  }
  if (Array.isArray(content.surfaces)) {
    const surfaces = content.surfaces.flatMap((value) => {
      const surface = RichUiSurfaceSchema.safeParse(value);
      return surface.success ? [surface.data] : [];
    });
    if (surfaces.length) fields.surfaces = surfaces;
  }
  if (typeof content.toolCallId === "string") fields.toolCallId = content.toolCallId;
  if (typeof content.content === "string") fields.toolContent = content.content;
  if (typeof content.error === "string") fields.toolError = content.error;
  const plan = PlanActivitySchema.safeParse(content.plan);
  if (plan.success) fields.plan = plan.data;
  const activity = StoredActivitySchema.safeParse(content.activity);
  if (activity.success) fields.activity = activity.data;
  const subagent = content.subagent;
  if (isRecord(subagent) && typeof subagent.runId === "string") fields.subagentRunId = subagent.runId;
  if (Array.isArray(content.subagents)) {
    const subagents = content.subagents.filter(isSubagent).map(copySubagent);
    if (subagents.length > 0) fields.subagents = subagents;
  }
  if (Array.isArray(content.providerState)) {
    const states = content.providerState.filter(isProviderState).map(copyProviderState);
    if (states.length > 0) fields.providerState = states;
  }
  return fields;
}

/** The messages.content value holding a message's fields: the shape readMessageContent reads. */
export function toMessageContent(role: MessageRole, fields: MessageContentFields): unknown {
  const subagent = fields.subagentRunId !== undefined ? { subagent: { runId: fields.subagentRunId } } : {};
  if (role === "reasoning") return { text: fields.text, ...fields.reasoning, ...subagent };
  const providerState = (role === "assistant" || role === "tool") && fields.providerState?.length
    ? { providerState: fields.providerState.map(copyProviderState) }
    : {};
  if (role === "tool") {
    return {
      toolCallId: fields.toolCallId ?? "",
      content: fields.toolContent ?? "",
      ...(fields.toolError !== undefined ? { error: fields.toolError } : {}),
      ...(fields.activity !== undefined ? { activity: StoredActivitySchema.parse(fields.activity) } : {}),
      ...subagent,
      ...providerState,
    };
  }
  return {
    text: fields.text,
    ...(role === "user" && fields.botMessage ? { botMessage: fields.botMessage } : {}),
    ...((role === "user" || role === "assistant") && fields.attachments?.length ? { attachments: fields.attachments } : {}),
    ...(role === "user" && fields.setup ? { setup: true } : {}),
    ...(role === "user" && fields.voice ? { voice: true } : {}),
    ...(role === "assistant" && fields.plan ? { plan: PlanActivitySchema.parse(fields.plan) } : {}),
    ...(role === "assistant" && fields.surfaces?.length ? { surfaces: fields.surfaces } : {}),
    ...(role === "assistant" && fields.toolCalls?.length ? { toolCalls: fields.toolCalls.map(copyToolCall) } : {}),
    ...(role === "assistant" && fields.subagents?.length ? { subagents: fields.subagents.map(copySubagent) } : {}),
    ...subagent,
    ...providerState,
  };
}

/** Whether a messages row was written inside a subagent: it stays out of every transcript. */
export function isSubagentMessage(row: { content: unknown }): boolean {
  return readMessageContent(row.content).subagentRunId !== undefined;
}

/** An AG-UI 0.0.59 Message of the roles OwnBot stores (text-only user content). */
export type AgUiMessage =
  | { id: string; role: "user" | "system"; content: string }
  | { id: string; role: "assistant"; content: string; toolCalls?: StoredToolCall[] }
  | { id: string; role: "tool"; content: string; toolCallId: string; error?: string };

/**
 * A messages row as an AG-UI Message, for clients and for the model transcript. Null for a role
 * OwnBot does not store.
 */
/** A user message OwnBot wrote for the bot: sent to the runtime, left out of everything people see. */
export function isSetupMessage(row: { role: string; content: unknown }): boolean {
  return row.role === "user" && readMessageContent(row.content).setup === true;
}

/**
 * The rows people see: setup messages left out, and a message that hung off one hung off that
 * message's parent instead, so the tree and the head stay whole.
 */
export function withoutSetupMessages<T extends { id: string; role: string; content: unknown; parentId: string | null }>(
  rows: readonly T[], headId: string | null,
): { rows: T[]; headId: string | null } {
  const setupParent = new Map(rows.filter(isSetupMessage).map((row) => [row.id, row.parentId]));
  if (setupParent.size === 0) return { rows: [...rows], headId };
  const visible = (id: string | null): string | null => {
    let current = id;
    while (current !== null && setupParent.has(current)) current = setupParent.get(current)!;
    return current;
  };
  return {
    rows: rows.filter((row) => !setupParent.has(row.id)).map((row) => setupParent.has(row.parentId ?? "") ? { ...row, parentId: visible(row.parentId) } : row),
    headId: visible(headId),
  };
}

export function toAgUiMessage(row: { id: string; role: string; content: unknown }): AgUiMessage | null {
  const fields = readMessageContent(row.content);
  switch (row.role) {
    case "user":
    case "system":
      return { id: row.id, role: row.role, content: fields.text };
    case "assistant":
      return {
        id: row.id,
        role: "assistant",
        content: fields.text,
        ...(fields.toolCalls !== undefined ? { toolCalls: fields.toolCalls } : {}),
      };
    case "tool":
      return {
        id: row.id,
        role: "tool",
        content: fields.toolContent ?? "",
        toolCallId: fields.toolCallId ?? "",
        ...(fields.toolError !== undefined ? { error: fields.toolError } : {}),
      };
    default:
      return null;
  }
}

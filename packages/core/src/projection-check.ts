import { canonicalJson } from "./canonical-json.ts";
import { INTERNAL_EVENT_TYPES } from "@ownbot/contracts";
import { type MessageContentFields, readMessageContent } from "./message.ts";
import { type ProjectedMessage, type StoredEvent, projectMessages } from "./project.ts";

/** A messages row as the comparison needs it. */
export interface StoredMessageRow {
  id: string;
  role: string;
  content: unknown;
  runId: string | null;
  parentId: string | null;
  createdAt: Date;
}

export interface ProjectionComparison {
  /** What differs, by message id and field name only: never message content. */
  problems: string[];
  /** Rows compared with their projection. */
  compared: number;
  /** Legacy user rows: never logged, so not rebuildable and not compared. */
  skippedLegacyUsers: number;
  hasLegacyEvents: boolean;
  hasAgUiEvents: boolean;
}

const LEGACY_EVENT_TYPES: ReadonlySet<string> = new Set(INTERNAL_EVENT_TYPES);

/**
 * Compares the projection of a thread's event log with its messages rows (both in their read
 * order). Messages from the AG-UI log are compared on id, role, content (text, tool calls, a tool
 * result's call id, content, error and activity, subagents, provider state), run and parent, in order.
 * Messages from legacy rows are compared without the parent (the tree of old threads came from
 * the backfill migration, not from events); legacy user messages, which were never logged, are
 * skipped. created_at is not compared.
 */
export function compareProjection(
  events: readonly StoredEvent[],
  rows: readonly StoredMessageRow[],
): ProjectionComparison {
  const projected = projectMessages(events);
  const projectedIds = new Set(projected.map((message) => message.id));
  const legacyIds = new Set<string>();
  let firstAgUiAt: Date | undefined;
  for (const event of events) {
    if (LEGACY_EVENT_TYPES.has(event.type)) {
      const messageId = (event.payload as { messageId?: unknown } | null)?.messageId;
      if (typeof messageId === "string") legacyIds.add(messageId);
    } else {
      firstAgUiAt ??= event.createdAt;
    }
  }

  // A user row the log never opened is legacy when it predates the AG-UI log of its thread.
  const comparable = rows.filter(
    (row) =>
      !(
        row.role === "user" &&
        !projectedIds.has(row.id) &&
        (firstAgUiAt === undefined || row.createdAt < firstAgUiAt)
      ),
  );

  const problems: string[] = [];
  const ids = (list: readonly { id: string }[]) => list.map((item) => item.id);
  if (ids(projected).join("\n") !== ids(comparable).join("\n")) {
    const stored = new Set(ids(comparable));
    const missing = ids(comparable).filter((id) => !projectedIds.has(id));
    const extra = ids(projected).filter((id) => !stored.has(id));
    problems.push(
      missing.length === 0 && extra.length === 0
        ? "order differs"
        : `ids differ: not projected [${missing.join(", ")}], not stored [${extra.join(", ")}]`,
    );
  } else {
    for (const [index, message] of projected.entries()) {
      const row = comparable[index]!;
      const fields = differingFields(message, row, legacyIds.has(message.id));
      if (fields.length > 0) problems.push(`${message.id}: ${fields.join(", ")}`);
    }
  }

  return {
    problems,
    compared: comparable.length,
    skippedLegacyUsers: rows.length - comparable.length,
    hasLegacyEvents: events.some((event) => LEGACY_EVENT_TYPES.has(event.type)),
    hasAgUiEvents: firstAgUiAt !== undefined,
  };
}

/** Tool calls compared by value; no tool calls and an empty list are the same. */
const sameToolCalls = (a: MessageContentFields["toolCalls"], b: MessageContentFields["toolCalls"]) =>
  JSON.stringify(a?.length ? a : null) === JSON.stringify(b?.length ? b : null);

function differingFields(message: ProjectedMessage, row: StoredMessageRow, legacy: boolean): string[] {
  const fields: string[] = [];
  const content = readMessageContent(row.content);
  if (message.role !== row.role) fields.push("role");
  if (message.text !== content.text) fields.push("text");
  if (JSON.stringify(message.botMessage ?? null) !== JSON.stringify(content.botMessage ?? null)) fields.push("botMessage");
  if ((["truncated", "interrupted", "startedAt", "endedAt", "spanId"] as const).some((key) => message.reasoning?.[key] !== content.reasoning?.[key])) fields.push("reasoning");
  if (!sameToolCalls(message.toolCalls, content.toolCalls)) fields.push("toolCalls");
  if (canonicalJson(message.surfaces ?? null) !== canonicalJson(content.surfaces ?? null)) fields.push("surfaces");
  if (message.toolCallId !== content.toolCallId) fields.push("toolCallId");
  if (message.toolContent !== content.toolContent) fields.push("toolContent");
  if (message.toolError !== content.toolError) fields.push("toolError");
  if (JSON.stringify(message.activity ?? null) !== JSON.stringify(content.activity ?? null)) fields.push("activity");
  if (message.subagentRunId !== content.subagentRunId) fields.push("subagentRunId");
  if (JSON.stringify(message.subagents ?? null) !== JSON.stringify(content.subagents ?? null)) fields.push("subagents");
  if (JSON.stringify(message.providerState ?? null) !== JSON.stringify(content.providerState ?? null)) fields.push("providerState");
  if (message.runId !== row.runId) fields.push("runId");
  if (!legacy && message.parentId !== row.parentId) fields.push("parentId");
  return fields;
}

/** A run_interrupts row as the comparison needs it. */
export interface StoredInterruptRow {
  id: string;
  runId: string;
  toolCallId: string | null;
  anchorMessageId: string;
}

/**
 * Compares a thread's interrupts with its event log and its messages: each run_interrupts row is
 * one of the interrupts its run's RUN_FINISHED {outcome: interrupt} sent, with the same tool call,
 * and its anchor message holds that call; each interrupt sent is stored. Problems name interrupt
 * ids and fields only.
 */
export function compareInterrupts(
  events: readonly StoredEvent[],
  interrupts: readonly StoredInterruptRow[],
  rows: readonly StoredMessageRow[],
): string[] {
  const sent = new Map<string, { runId: string | null; toolCallId: unknown }>();
  for (const event of events) {
    if (event.type !== "RUN_FINISHED") continue;
    const outcome = (event.payload as { outcome?: { type?: unknown; interrupts?: unknown } } | null)?.outcome;
    if (outcome?.type !== "interrupt" || !Array.isArray(outcome.interrupts)) continue;
    for (const interrupt of outcome.interrupts as Array<{ id?: unknown; toolCallId?: unknown }>) {
      if (typeof interrupt.id === "string") sent.set(interrupt.id, { runId: event.runId, toolCallId: interrupt.toolCallId });
    }
  }
  const messages = new Map(rows.map((row) => [row.id, readMessageContent(row.content)]));
  const problems: string[] = [];
  for (const interrupt of interrupts) {
    const frame = sent.get(interrupt.id);
    sent.delete(interrupt.id);
    if (!frame) {
      problems.push(`interrupt ${interrupt.id}: not sent`);
      continue;
    }
    const fields: string[] = [];
    if (frame.runId !== interrupt.runId) fields.push("runId");
    if ((frame.toolCallId ?? null) !== interrupt.toolCallId) fields.push("toolCallId");
    const anchor = messages.get(interrupt.anchorMessageId);
    if (!anchor?.toolCalls?.some((call) => call.id === interrupt.toolCallId)) fields.push("anchor");
    if (fields.length > 0) problems.push(`interrupt ${interrupt.id}: ${fields.join(", ")}`);
  }
  for (const id of sent.keys()) problems.push(`interrupt ${id}: not stored`);
  return problems;
}

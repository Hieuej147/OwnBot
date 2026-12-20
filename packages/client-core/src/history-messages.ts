import type { ThreadAssistantMessage, ThreadAssistantMessagePart, ThreadMessage, ToolCallMessagePart } from "@assistant-ui/core";
import { fromAgUiMessages } from "@assistant-ui/react-ag-ui";
import { A2UI_PART_NAME } from "@ownbot/contracts";
import type { Attachment, BotMessageView, StoredSubagent, ThreadHistoryMessage as ThreadMessageRow } from "@ownbot/contracts";
import { ACTIVITY_PART_NAME, PLAN_PART_NAME } from "./resume-fold.js";
import { EMPTY_REASONING_TEXT, visibleReasoningText } from "./live-reasoning.js";

/** Where react-ag-ui keeps a message's open interrupts: metadata.custom[AG_UI_METADATA_NAMESPACE]. */
const AG_UI_NAMESPACE = "agui";

export function rowToThreadMessage(row: {
  id: string;
  role: "user" | "assistant" | "system";
  content: string;
  createdAt: Date;
  botMessage?: BotMessageView | undefined;
  voice?: true | undefined;
  attachments?: Attachment[] | undefined;
}): ThreadMessage {
  const base = { id: row.id, createdAt: row.createdAt };
  const textContent = [{ type: "text" as const, text: row.content }];

  if (row.role === "user") {
    return {
      ...base,
      role: "user",
      content: textContent,
      attachments: [],
      metadata: { custom: { ...(row.botMessage ? { botMessage: row.botMessage } : {}), ...(row.voice ? { voice: true } : {}), ...(row.attachments?.length ? { attachments: row.attachments } : {}) } },
    };
  }
  if (row.role === "assistant") {
    return {
      ...base,
      role: "assistant",
      content: textContent,
      status: { type: "complete", reason: "unknown" },
      metadata: {
        unstable_state: null,
        unstable_annotations: [],
        unstable_data: [],
        steps: [],
        custom: row.attachments?.length ? { attachments: row.attachments } : {},
      },
    };
  }
  return { ...base, role: "system", content: [textContent[0]!], metadata: { custom: {} } };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The interrupts react-ag-ui keeps for an assistant message with these tool calls, and the
 * approval each gated call carries. Computed by react-ag-ui's own restore (fromAgUiMessages), so a
 * reloaded card offers Approve/Reject under exactly the conditions a live one does (isGate: every
 * interrupt of the batch a tool_call approval bound to one of the calls).
 */
function restoredApprovals(row: ThreadMessageRow): {
  interrupts: unknown[] | undefined;
  approvals: Map<string, NonNullable<ToolCallMessagePart["approval"]>>;
} {
  const [restored] = fromAgUiMessages([
    {
      id: row.id,
      role: "assistant",
      content: "",
      toolCalls: row.toolCalls ?? [],
      metadata: { custom: { [AG_UI_NAMESPACE]: { interrupts: row.interrupts } } },
    },
  ]);
  const approvals = new Map<string, NonNullable<ToolCallMessagePart["approval"]>>();
  for (const part of Array.isArray(restored?.content) ? restored.content : []) {
    if (part.type === "tool-call" && part.toolCallId && part.approval) approvals.set(part.toolCallId, part.approval);
  }
  const custom = isPlainObject(restored?.metadata) ? restored.metadata.custom : undefined;
  const namespaced = isPlainObject(custom) ? custom[AG_UI_NAMESPACE] : undefined;
  const interrupts = isPlainObject(namespaced) && Array.isArray(namespaced.interrupts) ? namespaced.interrupts : undefined;
  return { interrupts, approvals };
}

/**
 * A reasoning row as its part. Never assistant text: a row without its reasoning fields (timing,
 * flags) is shown as an empty block, its text left out.
 */
function reasoningPart(row: ThreadMessageRow): ThreadAssistantMessagePart {
  const agui = { reasoningId: row.id };
  if (!row.reasoning) return { type: "reasoning", text: EMPTY_REASONING_TEXT, providerMetadata: { agui } };
  return {
    type: "reasoning",
    text: visibleReasoningText(row.content),
    timing: { startedAt: row.reasoning.startedAt, completedAt: row.reasoning.endedAt },
    providerMetadata: { ownbot: { truncated: row.reasoning.truncated, interrupted: row.reasoning.interrupted }, agui },
  };
}

/** An assistant row as a thread message: its text, then one tool-call part per call it made. */
function assistantMessage(row: ThreadMessageRow): ThreadMessage & { role: "assistant" } {
  const { interrupts, approvals } = row.interrupts?.length
    ? restoredApprovals(row)
    : { interrupts: undefined, approvals: new Map() };
  const toolParts: ToolCallMessagePart[] = (row.toolCalls ?? []).map((call) => {
    const args = parseJson(call.function.arguments);
    // An approval that ran out is not offered again: the part carries the settled approval a
    // live card gets from react-ag-ui, so the card reads it as expired.
    const expired = row.expiredInterrupts?.find((entry) => entry.toolCallId === call.id);
    const approval = approvals.get(call.id) ?? (expired ? { id: expired.id, resolution: "expired" as const } : undefined);
    return {
      type: "tool-call",
      toolCallId: call.id,
      toolName: call.function.name,
      args: isPlainObject(args) ? (args as ToolCallMessagePart["args"]) : {},
      argsText: call.function.arguments,
      ...(approval ? { approval } : {}),
    };
  });
  const surfaces = new Map((row.surfaces ?? []).filter((surface) => surface.anchorMessageId === row.id)
    .map((surface) => [surface.surfaceId, surface]));
  const steps: ThreadAssistantMessagePart[] = toolParts.flatMap<ThreadAssistantMessagePart>((part) => [
    part, ...[...surfaces.values()].filter((surface) => surface.toolCallId === part.toolCallId)
      .map((data) => ({ type: "data" as const, name: A2UI_PART_NAME, data })),
  ]);
  const content: ThreadAssistantMessagePart[] = row.role === "reasoning"
    ? [reasoningPart(row)]
    : [
      ...(row.plan ? [{ type: "data" as const, name: PLAN_PART_NAME, data: row.plan }] : []),
      ...(row.content !== "" || toolParts.length === 0 ? [{ type: "text" as const, text: row.content }, ...steps] : steps),
    ];
  return {
    id: row.id,
    createdAt: new Date(row.createdAt),
    role: "assistant",
    content,
    // A run that stopped to ask is restored as react-ag-ui leaves it live: the message requires
    // action and holds the open interrupts, so a click after a reload resumes the same run.
    status: interrupts ? { type: "requires-action", reason: "interrupt" } : { type: "complete", reason: "unknown" },
    metadata: {
      unstable_state: null,
      unstable_annotations: [],
      unstable_data: [],
      steps: [],
      custom: {
        ...(interrupts ? { [AG_UI_NAMESPACE]: { interrupts } } : {}),
        ...(row.attachments?.length ? { attachments: row.attachments } : {}),
        ...(row.teachDraft ? { teachDraft: row.teachDraft } : {}),
      },
    },
  };
}

/**
 * An assistant row whose calls started subagents: its content with them nested. An approval open
 * inside a subagent is the holder's too, as react-ag-ui keeps a run's interrupts on its message:
 * the holder requires action and carries it, and the nested call carries its approval.
 */
function holderMessage(row: ThreadMessageRow, nested: { content: ThreadAssistantMessagePart[]; interrupts: unknown[] }): ThreadMessage {
  const message = assistantMessage(row);
  if (nested.interrupts.length === 0) return { ...message, content: nested.content };
  const own = (message.metadata.custom[AG_UI_NAMESPACE] as { interrupts?: unknown[] } | undefined)?.interrupts ?? [];
  return {
    ...message,
    content: nested.content,
    status: { type: "requires-action", reason: "interrupt" },
    metadata: { ...message.metadata, custom: { ...message.metadata.custom, [AG_UI_NAMESPACE]: { interrupts: [...own, ...nested.interrupts] } } },
  };
}

/**
 * A tool row's result on the call it answers: the JSON it holds (or its text), and with an error
 * isError plus the error code on the UI-only artifact — the card tells "rejected" and "cancelled"
 * from a failure by it, as a live card does by the approval react-ag-ui settled.
 */
function withResult(part: ToolCallMessagePart, row: ThreadMessageRow): ToolCallMessagePart {
  return {
    ...part,
    result: parseJson(row.content),
    ...(row.error !== undefined ? { isError: true, artifact: { error: row.error } } : {}),
  };
}

/** Deepest subagent nesting rebuilt, as react-ag-ui 0.0.66 nests live (run-aggregator MAX_SUBAGENT_DEPTH). */
const MAX_SUBAGENT_DEPTH = 16;

/** A subagent's status as react-ag-ui sets it live from SUBAGENT_STARTED / _FINISHED / _ERROR. */
function subagentStatus(status: StoredSubagent["status"]): ThreadAssistantMessage["status"] {
  switch (status) {
    case "running":
      return { type: "running" };
    case "suspended":
      return { type: "requires-action", reason: "interrupt" };
    case "failed":
      return { type: "incomplete", reason: "error" };
    default:
      return { type: "complete", reason: "unknown" };
  }
}

/** Puts `result` on the tool-call part of `content` answering `row`; false when no part holds that call. */
function applyResult(content: ThreadAssistantMessagePart[], row: ThreadMessageRow): boolean {
  const index = content.findIndex((part) => part.type === "tool-call" && part.toolCallId === row.toolCallId);
  if (index < 0) return false;
  content[index] = withResult(content[index] as ToolCallMessagePart, row);
  // What the call showed while it ran, where react-ag-ui puts it live: a data part after the call.
  if (row.activity) content.splice(index + 1, 0, { type: "data", name: ACTIVITY_PART_NAME, data: row.activity.content });
  return true;
}

/**
 * Subagents of an external agent, rebuilt as react-ag-ui nests them live: the
 * rows a subagent wrote (subagentRunId) become one assistant message, id = its subagentRunId, on
 * `messages` of the tool-call part that started it (the holder's `subagents` names that call),
 * nested again for a subagent's own subagents. Returns, per holder row id, its content with the
 * nested messages, and the open interrupts of the rows inside (the holder carries them, so an
 * answer resumes the run as from a live card). A subagent no holder lists stays flat, as live.
 */
function nestSubagents(rows: readonly ThreadMessageRow[], ownContent: (row: ThreadMessageRow) => ThreadAssistantMessagePart[]) {
  const callsOf = (row: ThreadMessageRow) => new Set((row.toolCalls ?? []).map((call) => call.id));
  const listed = new Set(
    rows.flatMap((row) => (row.subagents ?? []).filter((entry) => callsOf(row).has(entry.parentToolCallId)).map((entry) => entry.subagentRunId)),
  );
  const rowsOf = new Map<string, ThreadMessageRow[]>();
  for (const row of rows) {
    if (row.subagentRunId === undefined || !listed.has(row.subagentRunId)) continue;
    const own = rowsOf.get(row.subagentRunId) ?? [];
    own.push(row);
    rowsOf.set(row.subagentRunId, own);
  }

  /** A row's content with its subagents nested, and the interrupts found inside them. */
  const withSubagents = (row: ThreadMessageRow, depth: number, seen: ReadonlySet<string>) => {
    const content = [...ownContent(row)];
    const interrupts: unknown[] = [];
    for (const entry of row.subagents ?? []) {
      if (depth >= MAX_SUBAGENT_DEPTH || seen.has(entry.subagentRunId)) continue;
      const index = content.findIndex((part) => part.type === "tool-call" && part.toolCallId === entry.parentToolCallId);
      if (index < 0) continue;
      const inner = subagentMessage(entry, depth + 1, new Set([...seen, entry.subagentRunId]));
      interrupts.push(...inner.interrupts);
      const part = content[index] as ToolCallMessagePart;
      content[index] = { ...part, messages: [...(part.messages ?? []), inner.message] };
    }
    return { content, interrupts };
  };

  const subagentMessage = (entry: StoredSubagent, depth: number, seen: ReadonlySet<string>) => {
    const own = rowsOf.get(entry.subagentRunId) ?? [];
    const content: ThreadAssistantMessagePart[] = [];
    const interrupts: unknown[] = [];
    for (const row of own) {
      if (row.role !== "assistant" && row.role !== "reasoning") continue;
      const nested = withSubagents(row, depth, seen);
      content.push(...nested.content);
      interrupts.push(...(row.interrupts ?? []), ...nested.interrupts);
    }
    for (const row of own) if (row.role === "tool" && row.toolCallId !== undefined) applyResult(content, row);
    const message: ThreadMessage = {
      id: entry.subagentRunId,
      createdAt: new Date(own[0]?.createdAt ?? 0),
      role: "assistant",
      content,
      status: subagentStatus(entry.status),
      metadata: {
        unstable_state: null,
        unstable_annotations: [],
        unstable_data: [],
        steps: [],
        custom: {
          [AG_UI_NAMESPACE]: {
            name: entry.name,
            ...(entry.description !== undefined ? { description: entry.description } : {}),
            ...(entry.result !== undefined ? { result: entry.result } : {}),
            ...(entry.parentSubagentRunId !== undefined ? { parentSubagentRunId: entry.parentSubagentRunId } : {}),
          },
        },
      },
    };
    return { message, interrupts };
  };

  return { nested: new Set(rowsOf.keys()), withSubagents: (row: ThreadMessageRow) => withSubagents(row, 0, new Set()) };
}

/**
 * The server's rows as the message tree the client builds live:
 * - a tool row is not a message of its own: its result goes on the tool-call part of the nearest
 *   assistant ancestor holding that call, and its children hang from its parent instead (the
 *   server stores assistant → tool → assistant; a live client has assistant → assistant);
 * - an assistant row with open interrupts requires action and carries them, with the approval on
 *   each gated tool-call part;
 * - what a subagent wrote is nested under the tool call that started it (nestSubagents), and its
 *   rows are skipped like tool rows in the tree.
 * A head on a tool or subagent row moves to the message it hangs from.
 */
export function toThreadMessages(
  rows: readonly ThreadMessageRow[],
  headId: string | null,
): { messages: { message: ThreadMessage; parentId: string | null }[]; headId: string | null } {
  const rowsById = new Map(rows.map((row) => [row.id, row]));
  // A run's top-level reasoning row goes on the run's next assistant message, or its previous one
  // when none follows; found in two linear passes (by run) rather than a scan per row.
  const isRootReasoning = (row: ThreadMessageRow) => row.role === "reasoning" && row.subagentRunId === undefined;
  const isRootAssistant = (row: ThreadMessageRow) => row.role === "assistant" && row.subagentRunId === undefined;
  const following = new Map<string, string>();
  const nextByRun = new Map<string | null | undefined, string>();
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index]!;
    if (isRootAssistant(row)) nextByRun.set(row.runId, row.id);
    else if (isRootReasoning(row) && nextByRun.has(row.runId)) following.set(row.id, nextByRun.get(row.runId)!);
  }
  const reasoningTargets = new Map<string, string>();
  const before = new Map<string, ThreadAssistantMessagePart[]>();
  const after = new Map<string, ThreadAssistantMessagePart[]>();
  const previousByRun = new Map<string | null | undefined, string>();
  for (const row of rows) {
    if (isRootAssistant(row)) previousByRun.set(row.runId, row.id);
    if (!isRootReasoning(row)) continue;
    const next = following.get(row.id);
    const target = next ?? previousByRun.get(row.runId);
    if (target === undefined) continue;
    reasoningTargets.set(row.id, target);
    const destination = next !== undefined ? before : after;
    const parts = destination.get(target) ?? [];
    parts.push(reasoningPart(row));
    destination.set(target, parts);
  }
  const subagents = nestSubagents(rows, (row) => [...assistantMessage(row).content]);
  const hidden = (row: ThreadMessageRow | undefined) =>
    row !== undefined && (row.role === "tool" || reasoningTargets.has(row.id) || (row.subagentRunId !== undefined && subagents.nested.has(row.subagentRunId)));
  const messages = new Map<string, ThreadMessage>();
  for (const row of rows) {
    if (row.role === "tool" || hidden(row)) continue;
    if (row.role === "assistant" && row.subagents?.length) {
      messages.set(row.id, holderMessage(row, subagents.withSubagents(row)));
      continue;
    }
    messages.set(
      row.id,
      row.role === "assistant" || row.role === "reasoning"
        ? assistantMessage(row)
        : rowToThreadMessage({ id: row.id, role: row.role, content: row.content, createdAt: new Date(row.createdAt), botMessage: row.botMessage, voice: row.voice, attachments: row.attachments }),
    );
  }
  for (const [id, message] of messages) {
    if (message.role === "assistant") messages.set(id, { ...message, content: [...(before.get(id) ?? []), ...message.content, ...(after.get(id) ?? [])] });
  }

  /** The id a message hangs from once tool rows are gone: the nearest ancestor that is not one. */
  const visibleParent = (parentId: string | null): string | null => {
    const seen = new Set<string>();
    let id = parentId;
    while (id !== null && hidden(rowsById.get(id)) && !seen.has(id)) {
      seen.add(id);
      id = rowsById.get(id)!.parentId;
    }
    return id !== null && messages.has(id) ? id : null;
  };

  for (const row of rows) {
    // A subagent's results are on its own nested calls already.
    if (row.role !== "tool" || row.toolCallId === undefined || (row.subagentRunId !== undefined && subagents.nested.has(row.subagentRunId))) continue;
    const seen = new Set<string>();
    for (let id = visibleParent(row.parentId); id !== null && !seen.has(id); id = visibleParent(rowsById.get(id)!.parentId)) {
      seen.add(id);
      const message = messages.get(id);
      if (message?.role !== "assistant") continue;
      const content = [...message.content];
      if (!applyResult(content, row)) continue;
      messages.set(id, { ...message, content });
      break;
    }
  }

  return {
    messages: rows
      .filter((row) => messages.has(row.id))
      .map((row) => ({ message: messages.get(row.id)!, parentId: visibleParent(row.parentId) })),
    headId: headId !== null && hidden(rowsById.get(headId)) ? visibleParent(headId) : headId,
  };
}

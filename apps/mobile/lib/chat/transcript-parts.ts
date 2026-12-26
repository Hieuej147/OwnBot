import type { DataMessagePart, ReasoningMessagePart, ThreadMessage, ToolCallMessagePart } from "@assistant-ui/react-native";
import {
  A2UI_PART_NAME, AttachmentsSchema, placedVisualIds, CLAUDE_TODO_TOOL, PlanActivitySchema, PROVIDER_ACTIVITY_TOOL, RichUiPreviewSchema, RichUiSurfaceHeaderSchema,
  type Attachment, type PlanActivity,
} from "@ownbot/contracts";
import { PLAN_PART_NAME, readTaskCreateResult } from "@ownbot/client-core";
import { ATTACHMENTS_PART_NAME } from "../content/surface-events";

/** `placed`: the answer of its row places it at a marker, between the parts of its text. */
export type SurfacePart = { id: string; data: unknown; anchor?: string; revision: number; placed?: boolean };
export type TranscriptStep = {
  part: ToolCallMessagePart | ReasoningMessagePart;
  id: string;
  status: NonNullable<ThreadMessage["status"]>;
  breakBefore: boolean;
};
export type TranscriptRow = {
  message: ThreadMessage;
  steps: readonly TranscriptStep[];
  surfaces: readonly SurfacePart[];
  attachments: readonly Attachment[];
  tasks: readonly { callId: string; id: string }[];
  /** The latest plan of the turn this row opens (AG-UI PLAN activity). */
  plan?: PlanActivity;
};

const none: readonly never[] = [];
const cachedSurfaces = new WeakMap<DataMessagePart, SurfacePart | null>();
const cachedAttachments = new WeakMap<ThreadMessage, Attachment[]>();

function surfaceOf(part: DataMessagePart): SurfacePart | null {
  const saved = cachedSurfaces.get(part);
  if (saved !== undefined) return saved;
  const preview = RichUiPreviewSchema.safeParse(part.data);
  const header = preview.success ? undefined : RichUiSurfaceHeaderSchema.safeParse(part.data).data;
  const surface = preview.success ? { id: preview.data.surfaceId, data: part.data, revision: 0 }
    : header ? { id: header.surfaceId, anchor: header.anchorMessageId, revision: header.revision, data: part.data } : null;
  cachedSurfaces.set(part, surface);
  return surface;
}

const cachedPlans = new WeakMap<DataMessagePart, PlanActivity | null>();

function planOf(part: DataMessagePart): PlanActivity | null {
  const saved = cachedPlans.get(part);
  if (saved !== undefined) return saved;
  const plan = PlanActivitySchema.safeParse(part.data).data ?? null;
  cachedPlans.set(part, plan);
  return plan;
}

function attachmentsOf(message: ThreadMessage) {
  const saved = cachedAttachments.get(message);
  if (saved) return saved;
  const attachments = AttachmentsSchema.safeParse(message.metadata.custom.attachments).data ?? [];
  cachedAttachments.set(message, attachments);
  return attachments;
}

export function projectTranscript(messages: readonly ThreadMessage[]): TranscriptRow[] {
  const ids = new Set(messages.map(({ id }) => id));
  const picked = new Map<string, { messageId: string; part: SurfacePart }>();
  const attachments = new Map<string, Attachment[]>();
  const steps = new Map<string, TranscriptStep[]>();
  const tasks = new Map<string, { callId: string; id: string }[]>();
  let stepAnchor: string | undefined;
  let breakBefore = false;
  const plans = new Map<string, PlanActivity>();
  for (const message of messages) {
    if (message.role === "user") {
      stepAnchor = undefined;
      breakBefore = false;
    }
    for (const [index, part] of message.content.entries()) {
      if (part.type === "data" && part.name === PLAN_PART_NAME) {
        const plan = planOf(part);
        stepAnchor ??= message.id;
        if (plan) plans.set(stepAnchor, plan);
      } else if (message.role === "assistant" && (part.type === "tool-call" || part.type === "reasoning")) {
        const task = part.type === "tool-call" ? readTaskCreateResult(part) : undefined;
        if (task && part.type === "tool-call") {
          const cards = tasks.get(message.id) ?? [];
          cards.push({ callId: part.toolCallId, id: task.taskId });
          tasks.set(message.id, cards);
          breakBefore = true;
          continue;
        }
        stepAnchor ??= message.id;
        // A Claude TodoWrite list is shown as the plan, so its step is not listed again.
        if (part.type === "tool-call" && part.toolName === PROVIDER_ACTIVITY_TOOL && part.args.tool === CLAUDE_TODO_TOOL) continue;
        const list = steps.get(stepAnchor) ?? [];
        const id = part.type === "tool-call" ? part.toolCallId : `${message.id}:reasoning:${part.id ?? index}`;
        list.push({ part, id, status: message.status, breakBefore });
        steps.set(stepAnchor, list);
        breakBefore = false;
      } else if (part.type === "data" && part.name === A2UI_PART_NAME) {
        const surface = surfaceOf(part);
        if (!surface || (picked.get(surface.id)?.part.revision ?? 0) > surface.revision) continue;
        const messageId = surface.anchor && ids.has(surface.anchor) ? surface.anchor : message.id;
        picked.set(surface.id, { messageId, part: surface });
      } else if (part.type === "data" && part.name === ATTACHMENTS_PART_NAME) {
        const value = part.data;
        if (!value || typeof value !== "object" || !("messageId" in value) || typeof value.messageId !== "string"
          || !("attachments" in value) || !ids.has(value.messageId)) continue;
        const files = AttachmentsSchema.safeParse(value.attachments);
        if (files.success) attachments.set(value.messageId, files.data);
      }
      if (part.type === "text" && part.text.trim() || part.type === "data" && (part.name === PLAN_PART_NAME || part.name === A2UI_PART_NAME)) breakBefore = true;
    }
  }
  // A visual the bot placed in a later answer moves to that answer's row.
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const part of message.content) {
      if (part.type !== "text" || !part.text.includes("[[visual:")) continue;
      for (const id of placedVisualIds(part.text)) {
        const entry = [...picked.entries()].find(([surfaceId]) => surfaceId.toLowerCase() === id);
        if (entry) picked.set(entry[0], { messageId: message.id, part: { ...entry[1].part, placed: true } });
      }
    }
  }
  const surfaces = new Map<string, SurfacePart[]>();
  for (const { messageId, part } of picked.values()) {
    const list = surfaces.get(messageId) ?? [];
    list.push(part);
    surfaces.set(messageId, list);
  }
  return messages.map((message) => ({ message, steps: steps.get(message.id) ?? none, plan: plans.get(message.id),
    tasks: tasks.get(message.id) ?? none,
    surfaces: surfaces.get(message.id) ?? none, attachments: attachments.get(message.id) ?? attachmentsOf(message) }));
}

/**
 * True until the turn shows output. The host logs RUN_STARTED when it accepts the message, before a
 * worker picks it up, so that frame says nothing about waiting.
 */
export function awaitingOutput(messages: readonly ThreadMessage[]) {
  const newest = messages.at(-1);
  return newest?.role !== "assistant" || !newest.content.some((part) => part.type === "text" && part.text ||
    part.type === "tool-call" || part.type === "data");
}

export function sameList<Item>(left: readonly Item[], right: readonly Item[]) {
  return left === right || (left.length === right.length && left.every((item, index) => item === right[index]));
}

import type { AgUiInterrupt } from "@assistant-ui/react-ag-ui";
import type { DataMessagePart, ReasoningMessagePart, ThreadMessage, ToolCallMessagePart } from "@assistant-ui/react-native";
import {
  A2UI_PART_NAME, AttachmentsSchema, InterruptOriginSchema, CLAUDE_TODO_TOOL, PlanActivitySchema, PROVIDER_ACTIVITY_TOOL, RichUiPreviewSchema, RichUiSurfaceHeaderSchema,
  type Attachment, type PlanActivity,
} from "@ownbot/contracts";
import { ACTIVITY_PART_NAME, browserStepDetails, groupBrowserSteps, liveToolError, PLAN_PART_NAME, storedToolError, visualMarkerPositions } from "@ownbot/client-core";
import { ATTACHMENTS_PART_NAME } from "../content/surface-events";

/** `placed`: the answer of its row places it at a marker, between the parts of its text. */
export type SurfacePart = { id: string; data: unknown; anchor?: string; toolCallId?: string; revision: number; index: number; placed?: boolean };
type TraceStep = {
  part: ToolCallMessagePart | ReasoningMessagePart;
  id: string;
  status: NonNullable<ThreadMessage["status"]>;
};
type PositionedStep = TraceStep & { index: number; messageId: string };
type BrowserStep = { item: PositionedStep; details: NonNullable<ReturnType<typeof browserStepDetails>> };
export type TranscriptPart =
  | { kind: "text"; index: number; text: string }
  | { kind: "trace"; index: number; step: TraceStep }
  | { kind: "browser"; index: number; steps: BrowserStep[] };
export type TranscriptRow = {
  message: ThreadMessage;
  parts: readonly TranscriptPart[];
  surfaces: readonly SurfacePart[];
  attachments: readonly Attachment[];
  /** The latest plan of the turn this row opens (AG-UI PLAN activity). */
  plan?: PlanActivity;
};

export function linkedInterrupt(part: ToolCallMessagePart, interrupts: readonly AgUiInterrupt[]) {
  return interrupts.find((item) => item.id === part.approval?.id || item.toolCallId === part.toolCallId ||
    InterruptOriginSchema.safeParse(item.metadata?.ownbot).data?.toolCallId === part.toolCallId);
}

export function pendingApproval(part: ToolCallMessagePart, interrupts: readonly AgUiInterrupt[]) {
  if (part.approval?.resolution || part.approval?.approved !== undefined || part.result !== undefined && !part.isPreliminary) return;
  return linkedInterrupt(part, interrupts)?.id ?? part.approval?.id;
}

const none: readonly never[] = [];
const cachedSurfaces = new WeakMap<DataMessagePart, Omit<SurfacePart, "index"> | null>();
const cachedAttachments = new WeakMap<ThreadMessage, Attachment[]>();

function surfaceOf(part: DataMessagePart): Omit<SurfacePart, "index"> | null {
  const saved = cachedSurfaces.get(part);
  if (saved !== undefined) return saved;
  const preview = RichUiPreviewSchema.safeParse(part.data);
  const header = preview.success ? undefined : RichUiSurfaceHeaderSchema.safeParse(part.data).data;
  const surface = preview.success ? { id: preview.data.surfaceId, data: part.data, revision: 0 }
    : header ? { id: header.surfaceId, anchor: header.anchorMessageId, toolCallId: header.toolCallId, revision: header.revision, data: part.data } : null;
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

export function projectTranscript(messages: readonly ThreadMessage[], threadId?: string, interrupts: readonly AgUiInterrupt[] = []): TranscriptRow[] {
  const byId = new Map(messages.map((message) => [message.id, message]));
  const picked = new Map<string, { messageId: string; part: SurfacePart }>();
  const attachments = new Map<string, Attachment[]>();
  const parts = new Map<string, TranscriptPart[]>();
  const plans = new Map<string, PlanActivity>();
  let planAnchor: string | undefined;
  let adjacent: PositionedStep[] = [];
  function add(messageId: string, part: TranscriptPart) {
    const list = parts.get(messageId) ?? [];
    list.push(part);
    parts.set(messageId, list);
  }
  function flush() {
    for (const group of groupBrowserSteps(adjacent, ({ part }) => part.type === "tool-call" && !part.messages?.length && !part.mcp?.app &&
      !pendingApproval(part, interrupts) ? browserStepDetails(part, liveToolError(threadId, part.toolCallId)) : undefined)) {
      if (group.kind === "browser" && group.steps.length > 1) {
        const { item } = group.steps[0]!;
        add(item.messageId, { kind: "browser", index: item.index, steps: group.steps });
      } else {
        for (const step of group.kind === "step" ? [group.item] : group.steps.map(({ item }) => item)) {
          add(step.messageId, { kind: "trace", index: step.index, step });
        }
      }
    }
    adjacent = [];
  }

  for (const message of messages) {
    if (message.role === "user") {
      flush();
      planAnchor = undefined;
    }
    for (const [index, part] of message.content.entries()) {
      if (part.type === "data" && part.name === ACTIVITY_PART_NAME) continue;
      if (message.role === "assistant" && (part.type === "tool-call" || part.type === "reasoning")) {
        planAnchor ??= message.id;
        // TodoWrite is already represented by the plan. The provider's approval has its own card.
        if (part.type === "tool-call" && part.toolName === PROVIDER_ACTIVITY_TOOL && (part.args.tool === CLAUDE_TODO_TOOL ||
          (storedToolError(part.artifact) ?? liveToolError(threadId, part.toolCallId)) === "provider_permission_requested")) continue;
        const id = part.type === "tool-call" ? part.toolCallId : `${message.id}:reasoning:${part.id ?? index}`;
        adjacent.push({ part, id, status: message.status, index, messageId: message.id });
        continue;
      }
      if (part.type === "text" && !part.text.trim()) continue;
      flush();
      if (part.type === "text") {
        add(message.id, { kind: "text", index, text: part.text });
      } else if (part.type === "data" && part.name === PLAN_PART_NAME) {
        const plan = planOf(part);
        planAnchor ??= message.id;
        if (plan) plans.set(planAnchor, plan);
      } else if (part.type === "data" && part.name === A2UI_PART_NAME) {
        const surface = surfaceOf(part);
        if (!surface || (picked.get(surface.id)?.part.revision ?? 0) > surface.revision) continue;
        const messageId = surface.anchor && byId.has(surface.anchor) ? surface.anchor : message.id;
        const source = byId.get(messageId);
        const toolIndex = source?.content.findIndex((part) => part.type === "tool-call" && part.toolCallId === surface.toolCallId) ?? -1;
        const position = toolIndex >= 0 ? toolIndex : messageId === message.id ? index : source?.content.length ?? 0;
        picked.set(surface.id, { messageId, part: { ...surface, index: position } });
      } else if (part.type === "data" && part.name === ATTACHMENTS_PART_NAME) {
        const value = part.data;
        if (!value || typeof value !== "object" || !("messageId" in value) || typeof value.messageId !== "string"
          || !("attachments" in value) || !byId.has(value.messageId)) continue;
        const files = AttachmentsSchema.safeParse(value.attachments);
        if (files.success) attachments.set(value.messageId, files.data);
      }
    }
  }
  flush();
  const markers = visualMarkerPositions(messages);
  for (const [id, entry] of picked) {
    const marker = markers.get(id.toLowerCase());
    if (marker) picked.set(id, { messageId: marker.messageId, part: { ...entry.part, index: marker.index, placed: true } });
  }
  const surfaces = new Map<string, SurfacePart[]>();
  for (const { messageId, part } of picked.values()) {
    const list = surfaces.get(messageId) ?? [];
    list.push(part);
    surfaces.set(messageId, list);
  }
  return messages.map((message) => ({ message, parts: parts.get(message.id) ?? none, plan: plans.get(message.id),
    surfaces: surfaces.get(message.id) ?? none, attachments: attachments.get(message.id) ?? attachmentsOf(message) }));
}

/**
 * True until the turn shows output. The host logs RUN_STARTED when it accepts the message, before a
 * worker picks it up, so that frame says nothing about waiting.
 */
export function awaitingOutput(messages: readonly ThreadMessage[]) {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (message.role === "user") break;
    if (message.role === "assistant" && message.content.some((part) => part.type === "text" && part.text.trim() ||
      part.type === "tool-call" || part.type === "reasoning" || part.type === "data" && part.name !== ACTIVITY_PART_NAME)) return false;
  }
  return true;
}

function sameStep(left: TraceStep, right: TraceStep) {
  return left.id === right.id && left.part === right.part && left.status.type === right.status.type;
}

export function sameTranscriptParts(left: readonly TranscriptPart[], right: readonly TranscriptPart[]) {
  return left.length === right.length && left.every((part, index) => {
    const other = right[index];
    if (!other || part.index !== other.index) return false;
    if (part.kind === "text") return other.kind === "text" && part.text === other.text;
    if (part.kind === "trace") return other.kind === "trace" && sameStep(part.step, other.step);
    return other.kind === "browser" && part.steps.length === other.steps.length && part.steps.every(({ item, details }, stepIndex) => {
      const next = other.steps[stepIndex]!;
      return sameStep(item, next.item) && details.href === next.details.href && details.title === next.details.title &&
        details.pending === next.details.pending && details.failed === next.details.failed && details.visited === next.details.visited;
    });
  });
}

export function sameList<Item>(left: readonly Item[], right: readonly Item[]) {
  return left === right || (left.length === right.length && left.every((item, index) => item === right[index]));
}

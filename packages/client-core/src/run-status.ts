import type { ThreadMessage, ToolCallMessagePart } from "@assistant-ui/core";
import {
  ASK_UI_TOOL, ASK_USER_TOOL, CHANNEL_ASSIGN_TOOL, CHANNEL_TRANSFER_TOOL, RUN_HANDOFF_TOOLS,
  CLAUDE_QUESTION_TOOL, HTML_RENDER_TOOL, type RunActivitySource,
  UI_SHOW_TOOL, UI_UPDATE_TOOL, USER_COMPUTER_TOOLS,
} from "@ownbot/contracts";
import { runHandsOff, runMotion, type RunMotion, type RunMotionState } from "./avatar-motion.ts";
import { ACTIVITY_PART_NAME } from "./resume-fold.ts";
import { mappedToolIcon, traceCallInput } from "./tool-line.ts";

export function runActivityParts(messages: readonly ThreadMessage[], running: boolean, liveApproval = false) {
  let lastUser = messages.length - 1;
  while (lastUser >= 0 && messages[lastUser]?.role !== "user") lastUser--;
  const parts = messages.slice(lastUser + 1).flatMap((message) => message.role === "assistant" ? message.content : []);
  const text = parts.flatMap((part) => part.type === "text" && part.text.trim() ? [part.text.trim()] : []).join("\n");
  const pending = parts.filter((part): part is ToolCallMessagePart => part.type === "tool-call" &&
    (part.result === undefined || part.isPreliminary === true) && !part.isError && !part.approval?.resolution &&
    part.approval?.approved !== false);
  const last = messages.at(-1);
  const interrupted = last?.role === "assistant" && last.status.type === "requires-action" && last.status.reason === "interrupt";
  // A live question may leave the stream open until the person answers it.
  const waiting = liveApproval || interrupted || (running && pending.some(toolAwaitsAnswer));
  const active = running && !waiting ? pending.at(-1) : undefined;
  const hasParts = !!text || parts.some((part) => part.type !== "text" && (part.type !== "data" || part.name !== ACTIVITY_PART_NAME));
  return { hasParts, active, text, waiting };
}

export function toolAwaitsAnswer(part: ToolCallMessagePart): boolean {
  const { name } = traceCallInput(part);
  return (part.approval !== undefined && part.approval.approved === undefined) ||
    name === ASK_USER_TOOL || name === ASK_UI_TOOL || name === CLAUDE_QUESTION_TOOL;
}

type Activity = { hasParts: boolean; waiting: boolean; active?: Parameters<typeof traceCallInput>[0] | undefined };
type Options = {
  group?: boolean;
  streaming?: boolean;
  toolInView?: boolean;
  retry?: string | undefined;
  workerNotice?: string | undefined;
  source?: RunActivitySource | undefined;
  outcome?: "completed" | "failed" | undefined;
};

export type RunStatus = { motion: RunMotion | "done" | "failed"; label: string | undefined };

function activeToolLabel(name: string) {
  if (name === UI_SHOW_TOOL || name === UI_UPDATE_TOOL || name === HTML_RENDER_TOOL) return "Preparing a visual";
  const icon = mappedToolIcon(name);
  if (icon === "terminal") return "Running a command";
  if (icon === "file" || icon === "file-pencil") return "Working with files";
  if (icon === "search" || (icon === "link" && name !== "secret_request")) return "Searching the web";
  if (icon === "world" || USER_COMPUTER_TOOLS.includes(name) || (icon && /^(browser|computer)_/.test(name))) return "Using the browser";
  if (icon === "brain" || name === "channel_forget_memory") return "Checking memory";
  return "Working";
}

/** The run state of a live reply, for its avatar and status line. Group replies hand off only by assigning or transferring. */
export function liveRunState(activity: Activity, { group, retry, workerNotice, source }: Options = {}): RunMotionState {
  const tool = activity.active && traceCallInput(activity.active).name.toLowerCase();
  const handoff = tool !== undefined && (group ? tool === CHANNEL_ASSIGN_TOOL || tool === CHANNEL_TRANSFER_TOOL : RUN_HANDOFF_TOOLS.includes(tool));
  return { hasParts: activity.hasParts, waiting: activity.waiting, retry: !!retry, queued: !!workerNotice, handoff, source };
}

const RUN_LABELS = { "rate-limited": undefined, waiting: "Waiting for you", handoff: "Handing off", routine: "Running a routine", thinking: "Thinking", working: "Working" };

/** The status at the end of a live reply. The caller owns the run's lifetime and tool visibility. */
export function runStatus(activity: Activity, options: Options = {}): RunStatus | undefined {
  const { streaming, toolInView, retry, workerNotice, source, outcome } = options;
  if (outcome === "failed") return { motion: "failed", label: undefined };
  if (outcome === "completed") return { motion: "done", label: "Done" };
  const run = liveRunState(activity, options);
  // Streamed text speaks for itself, except while a routine runs or work is handed off.
  if (streaming && source !== "routine" && !runHandsOff(run)) return;
  const motion = runMotion(run);
  const tool = activity.active && traceCallInput(activity.active).name.toLowerCase();
  if (motion === "rate-limited") return { motion, label: retry };
  if (motion === "waiting") return { motion, label: activity.waiting ? RUN_LABELS.waiting : workerNotice };
  if (motion === "handoff") return { motion, label: tool === "send_message" ? "Messaging a bot" : RUN_LABELS.handoff };
  if (motion === "working" && tool) return { motion, label: toolInView ? undefined : activeToolLabel(tool) };
  return { motion, label: RUN_LABELS[motion] };
}

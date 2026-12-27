import type { ThreadMessage, ToolCallMessagePart } from "@assistant-ui/core";
import {
  ASK_UI_TOOL, ASK_USER_TOOL, CHANNEL_ASSIGN_TOOL, CHANNEL_REPLY_TOOL, CHANNEL_TRANSFER_TOOL,
  CLAUDE_QUESTION_TOOL, HTML_RENDER_TOOL, SEND_TO_CHANNEL_TOOL, type RunActivitySource,
  UI_SHOW_TOOL, UI_UPDATE_TOOL, USER_COMPUTER_TOOLS,
} from "@ownbot/contracts";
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

export type RunStatus = { motion: "thinking" | "working" | "waiting" | "rate-limited" | "handoff" | "routine" | "done" | "failed"; label: string | undefined };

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

const handoffTools = new Set([
  "send_message", "task_create", "task_continue", CHANNEL_ASSIGN_TOOL, CHANNEL_REPLY_TOOL,
  CHANNEL_TRANSFER_TOOL, SEND_TO_CHANNEL_TOOL, "agent", "task", "spawn_agent", "subagent", "run_subagent",
]);

/** The status at the end of a live reply. The caller owns the run's lifetime and tool visibility. */
export function runStatus(activity: Activity, { group, streaming, toolInView, retry, workerNotice, source, outcome }: Options = {}): RunStatus | undefined {
  if (outcome === "failed") return { motion: "failed", label: undefined };
  if (outcome === "completed") return { motion: "done", label: "Done" };
  const tool = activity.active && traceCallInput(activity.active).name.toLowerCase();
  const handingOff = group ? tool === CHANNEL_ASSIGN_TOOL || tool === CHANNEL_TRANSFER_TOOL
    : (tool !== undefined && handoffTools.has(tool)) || (source === "handoff" && !activity.hasParts);
  if (streaming && source !== "routine" && !handingOff) return;
  if (retry) return { motion: "rate-limited", label: retry };
  if (activity.waiting) return { motion: "waiting", label: "Waiting for you" };
  if (!activity.hasParts && workerNotice) return { motion: "waiting", label: workerNotice };
  if (handingOff) return { motion: "handoff", label: tool === "send_message" ? "Messaging a bot" : "Handing off" };
  if (source === "routine") return { motion: "routine", label: "Running a routine" };
  if (!activity.hasParts) return { motion: "thinking", label: "Thinking" };
  return { motion: "working", label: tool ? (toolInView ? undefined : activeToolLabel(tool)) : "Working" };
}

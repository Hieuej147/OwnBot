import type { ThreadMessage, ToolCallMessagePart } from "@assistant-ui/core";
import {
  ASK_UI_TOOL, ASK_USER_TOOL, CLAUDE_QUESTION_TOOL, HTML_RENDER_TOOL,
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
  const waiting = liveApproval || interrupted || (running && pending.some((part) => {
    const { name } = traceCallInput(part);
    return (part.approval !== undefined && part.approval.approved === undefined) ||
      name === ASK_USER_TOOL || name === ASK_UI_TOOL || name === CLAUDE_QUESTION_TOOL;
  }));
  const active = running && !waiting ? pending.at(-1) : undefined;
  const hasParts = !!text || parts.some((part) => part.type !== "text" && (part.type !== "data" || part.name !== ACTIVITY_PART_NAME));
  return { hasParts, active, text, waiting };
}

type Activity = { hasParts: boolean; waiting: boolean; active?: Parameters<typeof traceCallInput>[0] | undefined };
type Options = {
  streaming?: boolean;
  toolInView?: boolean;
  retry?: string | undefined;
  workerNotice?: string | undefined;
};

export type RunStatus = { motion: "thinking" | "working" | "waiting" | "rate-limited"; label: string | undefined };

function activeToolLabel(part: NonNullable<Activity["active"]>) {
  const name = traceCallInput(part).name.toLowerCase();
  if (name === UI_SHOW_TOOL || name === UI_UPDATE_TOOL || name === HTML_RENDER_TOOL) return "Preparing a visual";
  const icon = mappedToolIcon(name);
  if (icon === "terminal") return "Running a command";
  if (icon === "file" || icon === "file-pencil") return "Working with files";
  if (icon === "search" || (icon === "link" && name !== "secret_request")) return "Searching the web";
  if (icon === "world" || USER_COMPUTER_TOOLS.includes(name) || /^(browser|computer)_/.test(name)) return "Using the browser";
  if (icon === "brain" || name === "channel_forget_memory") return "Checking memory";
  if (name === "send_message") return "Messaging a bot";
  return "Working";
}

/** The status at the end of a live reply. The caller owns the run's lifetime and tool visibility. */
export function runStatus(activity: Activity, { streaming, toolInView, retry, workerNotice }: Options = {}): RunStatus | undefined {
  if (streaming) return;
  if (retry) return { motion: "rate-limited", label: retry };
  if (activity.waiting) return { motion: "waiting", label: "Waiting for you" };
  if (!activity.hasParts) return workerNotice
    ? { motion: "waiting", label: workerNotice }
    : { motion: "thinking", label: "Thinking" };
  return { motion: "working", label: activity.active
    ? (toolInView ? undefined : activeToolLabel(activity.active))
    : "Working" };
}

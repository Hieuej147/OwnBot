import { ACTIVITY_PART_NAME } from "@ownbot/client-core";
import type { ThreadMessage } from "@assistant-ui/react";
import { ASK_UI_TOOL, ASK_USER_TOOL, CLAUDE_QUESTION_TOOL, storedCallTarget } from "@ownbot/contracts";

export function threadActivityParts(messages: readonly ThreadMessage[], running: boolean, liveApproval = false) {
  const userFromEnd = [...messages].reverse().findIndex((message) => message.role === "user");
  const parts = messages.slice(userFromEnd === -1 ? 0 : messages.length - userFromEnd)
    .flatMap((message) => message.role === "assistant" ? message.content : []);
  const tail = parts.at(-1);
  const writing = tail?.type === "text" && tail.text.trim() !== "";
  const pending = parts.filter((part) => part.type === "tool-call")
    .filter((part) => (part.result === undefined || part.isPreliminary) && !part.isError
    && (!part.approval || part.approval.approved === true));
  const last = messages.at(-1);
  const interrupted = last?.role === "assistant" && last.status.type === "requires-action" && last.status.reason === "interrupt";
  // Live provider questions keep streaming and only receive a tool result after the person answers.
  const waiting = liveApproval || interrupted || (running && pending.some((part) => {
    const { name } = storedCallTarget({ name: part.toolName, arguments: part.argsText });
    return name === ASK_USER_TOOL || name === ASK_UI_TOOL || name === CLAUDE_QUESTION_TOOL;
  }));
  const active = waiting ? undefined : pending.at(-1);
  const motion: "waiting" | "working" | "thinking" = waiting ? "waiting" : active || writing ? "working" : "thinking";
  const hasParts = parts.some((part) => part.type === "text" ? !!part.text.trim() : part.type !== "data" || part.name !== ACTIVITY_PART_NAME);
  return { hasParts, active, writing, motion, waiting };
}

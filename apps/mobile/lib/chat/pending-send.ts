import type { ThreadHistoryResponse } from "@ownbot/contracts";
import { z } from "zod";

/**
 * A text send whose POST was cut off before the host answered. Its run id is the request's nonce:
 * the host follows the run it already started instead of starting a second one (rakazo unsent-sends).
 */
export const pendingSendSchema = z.object({ runId: z.string().uuid(), text: z.string().min(1).max(100_000) });

/** The text of the last user message, when it is text only; attachments are not sent again. */
export function sendText(messages: readonly { role: string; content?: unknown }[]): string | undefined {
  const message = [...messages].reverse().find((candidate) => candidate.role === "user");
  const content = message?.content;
  if (typeof content === "string") return content.trim() ? content : undefined;
  if (!Array.isArray(content) || content.length === 0) return;
  const parts = content as { type?: unknown; text?: unknown }[];
  if (!parts.every((part) => part.type === "text" && typeof part.text === "string")) return;
  const text = parts.map((part) => part.text as string).join("");
  return text.trim() ? text : undefined;
}

/** Whether the host took the send: its run is running, or it left messages on the thread. */
export function sendAdmitted(history: Pick<ThreadHistoryResponse, "activeRun" | "messages">, runId: string): boolean {
  return history.activeRun?.runId === runId || history.messages.some((message) => message.runId === runId);
}

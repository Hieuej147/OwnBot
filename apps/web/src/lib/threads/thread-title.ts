import type { ThreadMessage } from "@assistant-ui/core";
import { shortThreadTitle } from "@ownbot/contracts";

/**
 * The title the server gives a thread from its first user message (shortThreadTitle of its text
 * parts), so the chat shows it before the list is reloaded. No model call. Undefined when there is
 * no text.
 */
export function deriveThreadTitle(messages: readonly ThreadMessage[]): string | undefined {
  const first = messages.find((message) => message.role === "user");
  if (!first) return undefined;
  return shortThreadTitle(first.content.map((part) => (part.type === "text" ? part.text : "")).join(" "));
}

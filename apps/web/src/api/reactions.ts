import { ReactionsResponseSchema } from "@ownbot/contracts";
import { apiFetch, apiJson } from "./client.js";

/** One emoji on one message: how many reacted, and whether the current user is among them. */
export interface Reaction {
  emoji: string;
  count: number;
  reacted: boolean;
}

function reactionPath(threadId: string, messageId: string): string {
  return `/api/threads/${threadId}/messages/${encodeURIComponent(messageId)}/reactions`;
}

/** Idempotent; answers with the message's reactions afterwards. */
export async function addReaction(
  threadId: string,
  messageId: string,
  emoji: string,
): Promise<Reaction[]> {
  const init = {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ emoji }),
  };
  return ReactionsResponseSchema.parse(await apiJson<unknown>(reactionPath(threadId, messageId), init))
    .reactions;
}

/** Idempotent; the emoji goes on the path (a DELETE body is not reliably supported). */
export async function removeReaction(
  threadId: string,
  messageId: string,
  emoji: string,
): Promise<Reaction[]> {
  const path = `${reactionPath(threadId, messageId)}/${encodeURIComponent(emoji)}`;
  const response = await apiFetch(path, { method: "DELETE" });
  if (!response.ok) throw new Error(`DELETE ${path} failed: ${response.status}`);
  return ReactionsResponseSchema.parse(await response.json()).reactions;
}

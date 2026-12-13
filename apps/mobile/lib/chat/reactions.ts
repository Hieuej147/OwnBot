import { ReactionsResponseSchema, type Reaction, type ReactionEmoji } from "@ownbot/contracts";
import type { HostRequest } from "../api/host";
import { hostJson, jsonInit } from "../api/json";

export type ReactionMap = ReadonlyMap<string, readonly Reaction[]>;

/** Adds the emoji, or takes it back. The answer is the message's reactions afterwards. */
export async function setReaction(request: HostRequest, threadId: string, messageId: string, emoji: ReactionEmoji, on: boolean, signal: AbortSignal) {
  const path = `/api/threads/${threadId}/messages/${encodeURIComponent(messageId)}/reactions`;
  const { reactions } = on ? await hostJson(request, path, ReactionsResponseSchema, jsonInit("POST", { emoji }, signal))
    : await hostJson(request, `${path}/${encodeURIComponent(emoji)}`, ReactionsResponseSchema, { method: "DELETE", signal });
  return reactions;
}

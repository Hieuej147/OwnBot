import { ChatQueueResponseSchema, EditChatMessageSchema, EnqueueChatMessageSchema } from "@ownbot/contracts";
import type { HostRequest } from "../api/host";
import { HostResponseError, hostJson, jsonInit } from "../api/json";

export async function enqueueChatMessage(request: HostRequest, threadId: string,
  input: { messageId: string; text: string; voice?: true; artifactIds?: string[] }, signal: AbortSignal) {
  try {
    await hostJson(request, `/api/threads/${threadId}/queue`, ChatQueueResponseSchema,
      jsonInit("POST", EnqueueChatMessageSchema.parse(input), signal));
    return "accepted";
  } catch (error) {
    if (error instanceof HostResponseError && error.code === "thread_idle") return "thread_idle";
    throw error;
  }
}

export type ChatQueueAction = { kind: "edit"; text: string } | { kind: "cancel" | "move-first" };

export function changeQueuedChatMessage(request: HostRequest, threadId: string, messageId: string, action: ChatQueueAction, signal: AbortSignal) {
  const path = `/api/threads/${threadId}/queue/${messageId}`;
  return action.kind === "edit"
    ? hostJson(request, path, ChatQueueResponseSchema, jsonInit("PATCH", EditChatMessageSchema.parse({ text: action.text }), signal))
    : hostJson(request, `${path}/${action.kind}`, ChatQueueResponseSchema, { method: "POST", signal });
}

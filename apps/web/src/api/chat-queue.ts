import { ChatQueueResponseSchema, EditChatMessageSchema, EnqueueChatMessageSchema } from "@ownbot/contracts";
import { ApiError, apiJson } from "./client.js";

const headers = { "content-type": "application/json" };

export async function enqueueChatMessage(threadId: string, messageId: string, text: string, voice?: true, signal?: AbortSignal, artifactIds?: string[]): Promise<"accepted" | "thread_idle"> {
  try {
    const body = EnqueueChatMessageSchema.parse({ messageId, text, voice, artifactIds });
    ChatQueueResponseSchema.parse(await apiJson<unknown>(`/api/threads/${threadId}/queue`, {
      method: "POST", headers, body: JSON.stringify(body), signal,
    }));
    return "accepted";
  } catch (error) {
    if (error instanceof ApiError && error.status === 409 && (error.body as { error?: unknown } | null)?.error === "thread_idle") {
      return "thread_idle";
    }
    throw error;
  }
}

export type ChatQueueAction = { kind: "edit"; text: string } | { kind: "cancel" | "steer" | "move-first" };

export async function changeChatMessage(threadId: string, id: string, action: ChatQueueAction): Promise<void> {
  const path = `/api/threads/${threadId}/queue/${id}`;
  const response = action.kind === "edit"
    ? await apiJson<unknown>(path, { method: "PATCH", headers, body: JSON.stringify(EditChatMessageSchema.parse({ text: action.text })) })
    : await apiJson<unknown>(`${path}/${action.kind}`, { method: "POST" });
  ChatQueueResponseSchema.parse(response);
}

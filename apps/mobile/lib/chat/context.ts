import { threadMessagesPath } from "@ownbot/client-core";
import { ClearThreadContextResponseSchema, CompactThreadResponseSchema, ThreadHistoryResponseSchema } from "@ownbot/contracts";
import type { HostRequest } from "../api/host";
import { hostJson } from "../api/json";

export function clearChatContext(request: HostRequest, threadId: string) {
  return hostJson(request, `/api/threads/${threadId}/clear-context`, ClearThreadContextResponseSchema, { method: "POST" });
}

export function compactChatContext(request: HostRequest, threadId: string) {
  return hostJson(request, `/api/threads/${threadId}/compact`, CompactThreadResponseSchema, { method: "POST" });
}

export function earlierChatHistory(request: HostRequest, threadId: string, messageId: string | undefined, signal: AbortSignal) {
  const params = new URLSearchParams({ scope: "earlier" });
  if (messageId) params.set("messageId", messageId);
  return hostJson(request, `${threadMessagesPath(threadId)}?${params}`, ThreadHistoryResponseSchema, { signal });
}

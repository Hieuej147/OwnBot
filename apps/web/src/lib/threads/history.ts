// The thread history calls the chat runtime needs; also compiled by the testkit (node16 resolution), so imports keep `.js`.
export { loadHistory, resumeHistory, threadMessagesQuery, type ThreadMessagesResponse } from "../../api/threads.js";
import { type QueryClient } from "@tanstack/react-query";
import { queryKeys } from "@ownbot/client-core";
import type { ThreadContextReset, ThreadHistoryResponse } from "@ownbot/contracts";

export async function applyThreadContextReset(client: QueryClient, threadId: string, reset: ThreadContextReset): Promise<void> {
  const key = queryKeys.threadMessages(threadId);
  const known = client.getQueryData<ThreadHistoryResponse>(key)?.reset?.resetSeq ?? 0;
  if (known >= reset.resetSeq) {
    if (known === reset.resetSeq) void client.invalidateQueries({ queryKey: queryKeys.bots });
    return;
  }
  await client.cancelQueries({ queryKey: key }, { revert: false });
  client.setQueryData<ThreadHistoryResponse>(key, (history) => (history?.reset?.resetSeq ?? 0) >= reset.resetSeq
    ? history
    : { messages: [], headId: null, reset, ...(history?.queue ? { queue: history.queue } : {}) });
  void client.invalidateQueries({ queryKey: key });
  void client.invalidateQueries({ queryKey: queryKeys.bots });
}

export function storeThreadHistory(client: QueryClient | undefined, threadId: string, data: ThreadHistoryResponse): ThreadHistoryResponse {
  if (!client) return data;
  return client.setQueryData<ThreadHistoryResponse>(queryKeys.threadMessages(threadId), (current) =>
    current?.reset && current.reset.resetSeq > (data.reset?.resetSeq ?? 0) ? current : data) ?? data;
}

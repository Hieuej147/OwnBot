import { ThreadHistoryResponseSchema, ThreadTaskReportPageSchema, type ThreadRecord } from "@ownbot/contracts";
import { loadHistoryTaskReports, threadMessagesPath } from "@ownbot/client-core";
import type { HostRequest } from "../api/host";
import { hostJson } from "../api/json";
import type { SavedChats } from "../saved/saved-chats";

export async function readChatHistory(request: HostRequest, id: string, signal: AbortSignal) {
  const observedAt = Date.now();
  const firstPage = await hostJson(request, threadMessagesPath(id), ThreadHistoryResponseSchema, { signal });
  const history = await loadHistoryTaskReports(firstPage, id, "current",
    (path) => hostJson(request, path, ThreadTaskReportPageSchema, { signal }));
  return { history, observedAt };
}

export type ChatHistorySnapshot = Awaited<ReturnType<typeof readChatHistory>>;

export function saveChatHistory(saved: SavedChats, thread: ThreadRecord, snapshot: ChatHistorySnapshot,
  signal: AbortSignal, canWrite?: () => Promise<boolean>) {
  const { history, observedAt } = snapshot;
  return saved.writeChat({ ...thread, unread: history.readPosition?.unread ?? thread.unread }, history, { signal, observedAt, canWrite });
}

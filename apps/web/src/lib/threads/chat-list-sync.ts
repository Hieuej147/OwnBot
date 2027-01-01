import { catchUpChatPages, mergeChatPages, queryKeys, type ChatPages } from "@ownbot/client-core";
import type { QueryClient } from "@tanstack/react-query";
import { listChats, type Thread } from "../../api/threads";

const key = queryKeys.chatList;
const running = new WeakMap<QueryClient, { pending: boolean }>();

export function botChatsForThread(client: QueryClient, id: string) {
  const thread = client.getQueryData<Thread>(queryKeys.chat(id))
    ?? client.getQueryData<ChatPages>(key)?.pages.flatMap((page) => page.threads).find((row) => row.id === id);
  const cached = thread?.botId ?? client.getQueriesData<Thread[]>({ queryKey: queryKeys.botChatsRoot })
    .find(([, rows]) => Array.isArray(rows) && rows.some((row) => row.id === id))?.[0][1];
  return typeof cached === "string" ? queryKeys.botChats(cached) : queryKeys.botChatsRoot;
}

/** Refresh a mounted list without replaying its pagination cursors. */
export async function refreshChatList(client: QueryClient) {
  const query = client.getQueryCache().find({ queryKey: key, exact: true });
  if (!query) return;
  if (!query.isActive()) {
    void client.invalidateQueries({ queryKey: key, exact: true, refetchType: "none" });
    return;
  }
  const currentSync = running.get(client);
  if (currentSync) {
    currentSync.pending = true;
    return;
  }
  const sync = { pending: true };
  running.set(client, sync);
  const controller = new AbortController();
  const unsubscribe = client.getQueryCache().subscribe((event) => {
    if (event.type === "removed" && event.query === query) controller.abort();
  });
  const { signal } = controller;
  const read = () => client.getQueryData<ChatPages>(key);
  const finishPaging = async () => {
    // Let a page already in flight commit before updating the list.
    if (query.state.fetchStatus === "fetching") await query.promise?.catch(() => undefined);
  };
  try {
    while (sync.pending && !signal.aborted) {
      sync.pending = false;
      await finishPaging();
      if (signal.aborted || !query.isActive()) break;
      if (!read()) {
        await client.invalidateQueries({ queryKey: key, exact: true, refetchType: "active" }, { cancelRefetch: false });
        continue;
      }
      const since = read()?.pages[0]?.syncedAt;
      try {
        await catchUpChatPages((signal, cursor, watermark) => listChats(cursor, watermark, signal), signal, since,
          async (rows, syncedAt) => {
            await finishPaging();
            if (!signal.aborted) client.setQueryData<ChatPages>(key, (data) => data && mergeChatPages(data, rows, syncedAt));
          },
          async () => {
            const page = await listChats(undefined, undefined, signal);
            await finishPaging();
            if (!signal.aborted) client.setQueryData<ChatPages>(key, { pages: [page], pageParams: [undefined] });
          }, { maxPages: 1 });
      } catch { /* Keep the displayed pages. The next hint or outage tick can retry. */ }
    }
  } finally {
    unsubscribe();
    running.delete(client);
  }
}

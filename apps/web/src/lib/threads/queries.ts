import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { createContext, useContext, useEffect, useMemo, useSyncExternalStore } from "react";
import { FEED_STALE_MS, orderedChats, queryKeys } from "@ownbot/client-core";
import type { A2uiSurface } from "@ownbot/contracts";
import { getThread, getThreadSurface, listChats, listEarlierThreadMessages, listThreads, openBotInbox, threadMessagesQuery, type Thread, type ThreadMessagesResponse } from "../../api/threads";
import type { Bot } from "../../api/bots";
import { ApiError } from "../../api/client";
import { useFeedQueryOptions } from "../feed-query";
import { refreshChatList } from "./chat-list-sync";
import { getActiveRun, subscribeActiveRuns } from "../chat/active-run";

export type { Thread, ThreadMessagesResponse };

const ACTIVE_HISTORY_POLL_MS = 30_000;

export function useChatHistory(threadId: string | undefined, resumeFallback = false, freshOnMount = false) {
  const feed = useFeedQueryOptions();
  const liveRun = useSyncExternalStore(subscribeActiveRuns, () => threadId ? getActiveRun(threadId) : undefined);
  return useQuery({
    ...threadMessagesQuery(threadId ?? ""),
    ...feed,
    enabled: !!threadId,
    refetchOnMount: freshOnMount ? "always" : true,
    refetchInterval: (query) => {
      if (liveRun) return false;
      if (resumeFallback && query.state.data?.activeRun) return ACTIVE_HISTORY_POLL_MS;
      return feed.refetchInterval;
    },
  });
}

export function useChatSurface(threadId: string, surfaceId: string, enabled: boolean, live?: A2uiSurface) {
  return useQuery({
    queryKey: queryKeys.threadSurface(threadId, surfaceId),
    queryFn: ({ signal }) => getThreadSurface(threadId, surfaceId, signal),
    enabled,
    staleTime: Infinity,
    initialData: live,
    retry: (count, error) => !(error instanceof ApiError && error.status === 404) && count < 2,
  });
}

export function useEarlierChatHistory(threadId: string, resetSeq: number, messageId: string | undefined, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.earlierThreadMessages(threadId, resetSeq, messageId),
    queryFn: () => listEarlierThreadMessages(threadId, messageId),
    enabled,
    staleTime: FEED_STALE_MS,
    refetchOnReconnect: false,
    select: (history) => history.reset?.resetSeq === resetSeq ? history : undefined,
  });
}

export const EarlierChatHistoryContext = createContext<ThreadMessagesResponse | undefined>(undefined);

export function useDisplayedChatHistory(threadId: string | undefined): ThreadMessagesResponse | undefined {
  const earlier = useContext(EarlierChatHistoryContext);
  const current = useChatHistory(earlier ? undefined : threadId);
  return earlier ?? current.data;
}

/** Every bot's chats, newest activity first, one server page at a time (the sidebar). */
export function useChatList() {
  const client = useQueryClient();
  const feed = useFeedQueryOptions();
  const list = useInfiniteQuery({
    ...feed,
    queryKey: queryKeys.chatList,
    queryFn: ({ pageParam, signal }) => listChats(pageParam, undefined, signal),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page, _pages, _param, params) =>
      page.nextCursor && !params.includes(page.nextCursor) ? page.nextCursor : undefined,
    staleTime: Infinity,
    refetchOnMount: false,
    refetchInterval: false,
  });
  useEffect(() => {
    const state = client.getQueryState(queryKeys.chatList);
    if (state?.data && (state.isInvalidated || Date.now() - state.dataUpdatedAt > FEED_STALE_MS)) void refreshChatList(client);
  }, [client]);
  useEffect(() => {
    if (feed.refetchInterval === false) return;
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void refreshChatList(client);
    }, feed.refetchInterval);
    return () => clearInterval(timer);
  }, [client, feed.refetchInterval]);
  const threads = useMemo(() => orderedChats(list.data?.pages.flatMap((page) => page.threads) ?? []), [list.data]);
  return { ...list, threads };
}

/** One bot's non-archived chats, newest activity first (its tabs and its chat menu). */
export function useBotChats(botId: string) {
  return useQuery({ queryKey: queryKeys.botChats(botId), queryFn: () => listThreads(botId), ...useFeedQueryOptions() });
}

/**
 * The thread a bot's main chat opens: one stable default thread, its inbox, which the server makes
 * on first use and never archives. A CLI bot and a remote agent alike, so a new chat never takes
 * the Main tab's place.
 */
export function useDefaultThread(bot: Pick<Bot, "id"> | undefined) {
  return useQuery({
    queryKey: queryKeys.defaultThread(bot?.id ?? ""),
    queryFn: async () => (await openBotInbox(bot!.id)).id,
    enabled: bot !== undefined,
    staleTime: Infinity,
    retry: (count, error) => !(error instanceof ApiError && error.status === 404) && count < 2,
  });
}

/** One chat's record (its bot); missing, foreign and malformed ids all come back as not found. */
/** A chat by id; `fetch: false` only watches the cache, where a chat the person lost becomes null. */
export function useChat(threadId: string | undefined, { fetch = true } = {}) {
  return useQuery<Thread | null>({
    queryKey: queryKeys.chat(threadId ?? ""),
    queryFn: () => getThread(threadId!),
    enabled: threadId !== undefined && fetch,
    staleTime: Infinity,
    retry: (count, error) => !(error instanceof ApiError && error.status === 404) && count < 2,
  });
}

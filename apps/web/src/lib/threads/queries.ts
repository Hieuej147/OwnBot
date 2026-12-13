import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { createContext, useContext } from "react";
import { queryKeys } from "@ownbot/client-core";
import type { A2uiSurface } from "@ownbot/contracts";
import { getThread, getThreadSurface, listChats, listEarlierThreadMessages, listThreads, openBotInbox, threadMessagesQuery, type Thread, type ThreadMessagesResponse } from "../../api/threads";
import type { Bot } from "../../api/bots";
import { ApiError } from "../../api/client";

export type { Thread, ThreadMessagesResponse };

const ACTIVE_HISTORY_POLL_MS = 30_000;
const IDLE_HISTORY_POLL_MS = 60_000;

export function useChatHistory(threadId: string | undefined, poll = false, freshOnMount = false) {
  return useQuery({
    ...threadMessagesQuery(threadId ?? ""),
    enabled: !!threadId,
    refetchOnMount: freshOnMount ? "always" : true,
    refetchInterval: poll ? (query) => query.state.data?.activeRun ? ACTIVE_HISTORY_POLL_MS : IDLE_HISTORY_POLL_MS : false,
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
    staleTime: 30_000,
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
  return useInfiniteQuery({
    queryKey: queryKeys.chatList,
    queryFn: ({ pageParam }) => listChats(pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    refetchInterval: 30_000,
    refetchIntervalInBackground: false,
  });
}

/** The loaded pages as one list. A chat that moved up between page loads appears once, at its newest place. */
export function flattenChats(pages: readonly { threads: readonly Thread[] }[] | undefined): Thread[] {
  const seen = new Set<string>();
  const chats: Thread[] = [];
  for (const page of pages ?? []) for (const thread of page.threads) if (!seen.has(thread.id)) { seen.add(thread.id); chats.push(thread); }
  return chats;
}

/** One bot's non-archived chats, newest activity first (its tabs and its chat menu). */
export function useBotChats(botId: string) {
  return useQuery({ queryKey: queryKeys.botChats(botId), queryFn: () => listThreads(botId), refetchInterval: 30_000, refetchIntervalInBackground: false });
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
export function useChat(threadId: string | undefined) {
  return useQuery({
    queryKey: queryKeys.chat(threadId ?? ""),
    queryFn: () => getThread(threadId!),
    enabled: threadId !== undefined,
    staleTime: Infinity,
    retry: (count, error) => !(error instanceof ApiError && error.status === 404) && count < 2,
  });
}

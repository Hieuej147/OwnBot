import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { showInitialLoading } from "../appearance/initial-loading";
import { useSession } from "../session/session";
import { useSessionServices } from "../session/session-root";
import { listBots, listChats, mobileBotsKey, mobileChatsKey, orderedChats, type Inbox } from "./inbox";

export function useBots(focused: boolean, watchActivity = false) {
  const { request, foreground } = useSession();
  const { changes } = useSessionServices();
  const query = useQuery({ queryKey: mobileBotsKey, enabled: focused && !!foreground,
    queryFn: ({ signal }) => listBots(request, signal), staleTime: 30_000 });
  const { refetch } = query;
  useEffect(() => {
    if (!focused || !foreground) return;
    if (watchActivity) void refetch({ cancelRefetch: false });
    return changes.subscribe((change) => {
      if (change.topic === "ready" || change.topic === "safety" || change.topic === "bots" || (watchActivity && change.topic === "thread")) {
        void refetch({ cancelRefetch: false });
      }
    });
  }, [changes, focused, foreground, refetch, watchActivity]);
  return query;
}

export function useInbox(focused: boolean) {
  const { foreground, request } = useSession();
  const { changes, saved, lifetime } = useSessionServices();
  const bots = useBots(focused, true);
  const chats = useInfiniteQuery({
    queryKey: mobileChatsKey, enabled: focused && !!foreground, staleTime: 30_000,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ signal, pageParam }) => listChats(request, signal, pageParam),
    getNextPageParam: (page, _pages, _parameter, parameters) =>
      page.nextCursor && !parameters.includes(page.nextCursor) ? page.nextCursor : undefined,
  });
  const [savedInbox, setSavedInbox] = useState<Inbox>();
  const [manual, setManual] = useState(false);
  const { refetch } = chats;

  useEffect(() => {
    if (!focused || !foreground) return;
    void saved.readInbox().then((inbox) => { if (!lifetime.aborted && !foreground.aborted) setSavedInbox(inbox); });
  }, [focused, foreground, lifetime, saved]);

  useEffect(() => {
    if (!focused || !foreground) return;
    void refetch({ cancelRefetch: false });
    return changes.subscribe((change) => {
      if (change.topic === "ready" || change.topic === "safety" || change.topic === "thread" || change.topic === "bots") {
        void refetch({ cancelRefetch: false });
      }
    });
  }, [changes, focused, foreground, refetch]);

  const loaded = useMemo(() => chats.data && orderedChats(chats.data.pages.flatMap((page) => page.threads)), [chats.data]);
  useEffect(() => {
    if (focused && foreground && !foreground.aborted && loaded && bots.data && !chats.isError && !bots.isError && !lifetime.aborted) {
      void saved.writeInbox({ threads: loaded, bots: bots.data });
    }
  }, [bots.data, bots.isError, chats.isError, focused, foreground, lifetime, loaded, saved]);

  async function loadMore() {
    if (!focused || !foreground || !chats.hasNextPage || chats.isFetching || manual) return;
    await chats.fetchNextPage({ cancelRefetch: false });
  }

  async function refresh() {
    if (!foreground || manual) return;
    setManual(true);
    try {
      await Promise.all([refetch({ cancelRefetch: false }), bots.refetch({ cancelRefetch: false })]);
    } finally { if (!lifetime.aborted) setManual(false); }
  }

  const available = !!loaded || !!savedInbox;
  const inbox = useMemo(() => ({ threads: loaded ?? savedInbox?.threads ?? [], bots: bots.data ?? savedInbox?.bots ?? [] }),
    [bots.data, loaded, savedInbox]);
  return {
    inbox,
    loading: showInitialLoading({ isPending: chats.isPending, hasContent: available, refreshing: manual }),
    pending: !available && chats.isPending,
    offline: (chats.isError && !chats.isFetchNextPageError) || bots.isError,
    showingSaved: !loaded && !!savedInbox,
    cursor: chats.hasNextPage, loadMore, paging: chats.isFetchingNextPage, pageError: chats.isFetchNextPageError, refresh, manual,
  };
}

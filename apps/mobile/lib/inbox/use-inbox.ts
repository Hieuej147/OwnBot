import { recentBotActivity } from "@ownbot/client-core";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { showInitialLoading } from "../appearance/initial-loading";
import { useSession } from "../session/session";
import { useSessionServices } from "../session/session-root";
import { chatListOptions, saveInboxSnapshot } from "./chat-catchup";
import { listBots, mobileBotsKey, mobileChatsKey, orderedChats, type Inbox } from "./inbox";

export function useBots(focused: boolean) {
  const { request, foreground } = useSession();
  return useQuery({ queryKey: mobileBotsKey, enabled: focused && !!foreground,
    queryFn: ({ signal }) => listBots(request, signal), staleTime: Infinity });
}

export function useInbox(focused: boolean) {
  const { foreground, request } = useSession();
  const { saved, lifetime } = useSessionServices();
  const client = useQueryClient();
  const bots = useBots(focused);
  const chats = useInfiniteQuery({
    ...chatListOptions(request, foreground),
    // The session restores the inbox and checks its watermark before initiating the first request.
    enabled: focused && !!foreground && !!client.getQueryData(mobileChatsKey),
    staleTime: Infinity,
  });
  const [savedInbox, setSavedInbox] = useState<Inbox>();
  const [manual, setManual] = useState(false);
  const { refetch } = chats;
  const written = useRef<{ chats: typeof chats.data; bots: typeof bots.data } | undefined>(undefined);

  useEffect(() => {
    if (client.getQueryData(mobileChatsKey)) return;
    let mounted = true;
    void saved.readInbox().then((inbox) => { if (mounted && !lifetime.aborted) setSavedInbox(inbox); });
    return () => { mounted = false; };
  }, [client, lifetime, saved]);

  const loaded = useMemo(() => chats.data && orderedChats(chats.data.pages.flatMap((page) => page.threads)), [chats.data]);
  useEffect(() => {
    if (focused && foreground && !foreground.aborted && chats.data && bots.data && !chats.isError && !bots.isError && !lifetime.aborted) {
      if (written.current?.chats === chats.data && written.current.bots === bots.data) return;
      written.current = { chats: chats.data, bots: bots.data };
      void saveInboxSnapshot(saved, chats.data, bots.data, foreground);
    }
  }, [bots.data, bots.isError, chats.data, chats.isError, focused, foreground, lifetime, saved]);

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
  const rawBots = bots.data ?? savedInbox?.bots;
  const receivedAt = bots.data ? bots.dataUpdatedAt : Date.parse(savedInbox?.syncedAt ?? "");
  const failures = useRef(new Map<string, number>());
  const [clock, setClock] = useState(Date.now);
  const activity = useMemo(() => recentBotActivity(rawBots, receivedAt, failures.current, Math.max(clock, Date.now())),
    [rawBots, receivedAt, clock]);
  useEffect(() => {
    failures.current = activity.failures;
    if (!Number.isFinite(activity.next)) return;
    const timer = setTimeout(() => setClock(Date.now()), Math.max(1, activity.next - Date.now()));
    return () => clearTimeout(timer);
  }, [activity]);
  const inbox = useMemo(() => ({ threads: loaded ?? savedInbox?.threads ?? [], bots: activity.roster ?? [] }),
    [activity.roster, loaded, savedInbox]);
  return {
    inbox,
    loading: showInitialLoading({ isPending: chats.isPending, hasContent: available, refreshing: manual }),
    pending: !available && chats.isPending,
    offline: (chats.isError && !chats.isFetchNextPageError) || bots.isError,
    showingSaved: !loaded && !!savedInbox,
    cursor: chats.hasNextPage, loadMore, paging: chats.isFetchingNextPage, pageError: chats.isFetchNextPageError, refresh, manual,
  };
}

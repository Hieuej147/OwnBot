import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ThreadPage } from "@ownbot/contracts";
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
  const first = useQuery({ queryKey: mobileChatsKey, enabled: focused && !!foreground,
    queryFn: ({ signal }) => listChats(request, signal), staleTime: 30_000 });
  const [savedInbox, setSavedInbox] = useState<Inbox>();
  const [older, setOlder] = useState<ThreadPage[]>([]);
  const [manual, setManual] = useState(false);
  const [pageError, setPageError] = useState(false);
  const [paging, setPaging] = useState(false);
  const pagingRequest = useRef<AbortController | undefined>(undefined);
  const { refetch } = first;

  useEffect(() => {
    void saved.readInbox().then((inbox) => { if (!lifetime.aborted) setSavedInbox(inbox); });
  }, [lifetime, saved]);

  useEffect(() => {
    if (!focused || !foreground) return;
    return changes.subscribe((change) => {
      if (change.topic === "ready" || change.topic === "safety" || change.topic === "thread" || change.topic === "bots") {
        void refetch({ cancelRefetch: false });
      }
    });
  }, [changes, focused, foreground, refetch]);

  useEffect(() => () => { pagingRequest.current?.abort(); }, [focused, foreground]);

  const loaded = useMemo(() => first.data ? orderedChats([
    ...first.data.threads, ...older.flatMap((page) => page.threads),
  ]) : undefined, [first.data, older]);
  useEffect(() => {
    if (loaded && bots.data && !first.isError && !bots.isError && !lifetime.aborted) {
      void saved.writeInbox({ threads: loaded, bots: bots.data });
    }
  }, [bots.data, bots.isError, first.isError, lifetime, loaded, saved]);

  const cursor = (older.at(-1) ?? first.data)?.nextCursor;
  async function loadMore() {
    if (!focused || !foreground || !cursor || pagingRequest.current || manual) return;
    const pageRequest = new AbortController();
    pagingRequest.current = pageRequest;
    setPaging(true);
    setPageError(false);
    try {
      const page = await listChats(request, pageRequest.signal, cursor);
      if (pageRequest.signal.aborted || foreground.aborted || lifetime.aborted) return;
      setOlder((current) => [...current, { ...page,
        nextCursor: page.nextCursor === cursor || current.some((previous) => previous.nextCursor === page.nextCursor) ? null : page.nextCursor,
      }]);
    } catch { if (!pageRequest.signal.aborted && !foreground.aborted && !lifetime.aborted) setPageError(true); }
    finally { pagingRequest.current = undefined; setPaging(false); }
  }

  async function refresh() {
    if (!foreground || manual) return;
    pagingRequest.current?.abort();
    setManual(true);
    try {
      const result = await refetch({ cancelRefetch: false });
      if (result.isSuccess && !foreground.aborted && !lifetime.aborted) setOlder([]);
      await bots.refetch({ cancelRefetch: false });
    } finally { if (!lifetime.aborted) setManual(false); }
  }

  const available = !!loaded || !!savedInbox;
  const inbox = useMemo(() => ({ threads: loaded ?? savedInbox?.threads ?? [], bots: bots.data ?? savedInbox?.bots ?? [] }),
    [bots.data, loaded, savedInbox]);
  return {
    inbox,
    loading: !available && first.isPending,
    offline: first.isError || bots.isError,
    showingSaved: !loaded && !!savedInbox,
    cursor, loadMore, paging, pageError, refresh, manual,
  };
}

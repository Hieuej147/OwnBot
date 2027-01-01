import { historyMessages, queryKeys } from "@ownbot/client-core";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { useSession } from "../session/session";
import { useSessionServices } from "../session/session-root";
import { countUnreadGroups, listGroupMemories, listGroups, listGroupTasks, readGroup, readGroupHistory, updateGroupReadState } from "./api";

/** Change signals report new work. This covers a signal that was lost while bots work. */
const OPEN_TASKS_MS = 15_000;

export function useGroups(focused: boolean, archived = false) {
  const { request, foreground } = useSession();
  return useQuery({ queryKey: archived ? [...queryKeys.channels, "archived"] : queryKeys.channels, enabled: focused && !!foreground,
    queryFn: ({ signal }) => listGroups(request, archived, signal) });
}

export function useUnreadGroupCount() {
  const { request, foreground } = useSession();
  const { changes } = useSessionServices();
  const query = useQuery({ queryKey: [...queryKeys.channels, "unread-count"], enabled: !!foreground,
    queryFn: ({ signal }) => countUnreadGroups(request, signal) });
  const { refetch } = query;
  useEffect(() => {
    if (!foreground) return;
    void refetch({ cancelRefetch: false });
    return changes.subscribe((change) => {
      if (change.topic === "channel" || change.topic === "channel-read" || change.topic === "ready" || change.topic === "safety") {
        void refetch({ cancelRefetch: false });
      }
    });
  }, [changes, foreground, refetch]);
  return query;
}

export function useGroup(id: string) {
  const { request, foreground } = useSession();
  return useQuery({ queryKey: queryKeys.channel(id), enabled: !!foreground, retry: false, queryFn: ({ signal }) => readGroup(request, id, signal) });
}

/** Reads everything about one group again, and the list that shows its name and time. */
export function useGroupChanged(id: string) {
  const client = useQueryClient();
  return useCallback(async () => {
    void client.invalidateQueries({ queryKey: queryKeys.channels, exact: true });
    await client.invalidateQueries({ queryKey: queryKeys.channel(id) });
  }, [client, id]);
}

export function useGroupHistory(id: string, focused: boolean) {
  const { request, foreground } = useSession();
  const query = useInfiniteQuery({
    queryKey: queryKeys.channelHistory(id), enabled: focused && !!foreground, initialPageParam: undefined as number | undefined,
    queryFn: ({ pageParam, signal }) => readGroupHistory(request, id, pageParam, signal), getNextPageParam: (page) => page.olderCursor ?? undefined,
  });
  const { data } = query;
  return { ...query, messages: useMemo(() => historyMessages(data?.pages).reverse(), [data]) };
}

export function useReadOpenGroup(id: string, seq: number | undefined, focused: boolean) {
  const { request, foreground } = useSession();
  const { lifetime } = useSessionServices();
  useEffect(() => {
    if (!focused || !foreground || seq === undefined) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([foreground, lifetime, controller.signal]);
    const frame = requestAnimationFrame(() => {
      if (signal.aborted) return;
      // The host announces the new read position as a channel-read change, which refreshes the unread count.
      void updateGroupReadState(request, id, seq, signal).catch(() => undefined);
    });
    return () => { cancelAnimationFrame(frame); controller.abort(); };
  }, [focused, foreground, id, lifetime, request, seq]);
}

export function useGroupWork(id: string, focused: boolean) {
  const client = useQueryClient();
  const { request, foreground } = useSession();
  const enabled = focused && !!foreground;
  const open = useQuery({ queryKey: queryKeys.channelOpenTasks(id), enabled, queryFn: ({ signal }) => listGroupTasks(request, id, "open", signal),
    refetchInterval: ({ state }) => state.data?.length ? OPEN_TASKS_MS : false });
  const stopped = useQuery({ queryKey: queryKeys.channelStoppedTasks(id), enabled, queryFn: ({ signal }) => listGroupTasks(request, id, "stopped", signal) });
  // A task leaves the open list when it ends. Its answer is then in the history.
  const ids = open.data?.map((task) => task.id).join();
  const seen = useRef(ids);
  useEffect(() => {
    if (seen.current && ids !== undefined && seen.current.split(",").some((task) => !ids.includes(task))) {
      void client.invalidateQueries({ queryKey: queryKeys.channelHistory(id) });
      void client.invalidateQueries({ queryKey: queryKeys.channelStoppedTasks(id) });
    }
    seen.current = ids;
  }, [client, id, ids]);
  return { open: open.data ?? [], stopped: stopped.data ?? [], failed: open.isError || stopped.isError };
}

export function useGroupMemories(id: string) {
  const { request, foreground } = useSession();
  return useQuery({ queryKey: queryKeys.channelMemories(id), enabled: !!foreground, queryFn: ({ signal }) => listGroupMemories(request, id, signal) });
}

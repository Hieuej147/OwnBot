import { historyMessages, queryKeys } from "@ownbot/client-core";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { useSession } from "../session/session";
import { listGroupMemories, listGroups, listGroupTasks, readGroup, readGroupHistory } from "./api";

/** Change signals report new work. This covers a signal that was lost while bots work. */
const OPEN_TASKS_MS = 15_000;

export function useGroups(focused: boolean, archived = false) {
  const { request, foreground } = useSession();
  return useQuery({ queryKey: archived ? [...queryKeys.channels, "archived"] : queryKeys.channels, enabled: focused && !!foreground,
    queryFn: ({ signal }) => listGroups(request, archived, signal) });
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

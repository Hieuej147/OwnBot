import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { FEED_STALE_MS, queryKeys } from "@ownbot/client-core";
import { listBots } from "../../api/bots";
import { confirmRoutineCompletion, listNotifications, listRoutineCompletions, markNotification, workerStatus } from "../../api/notifications";

import { useFeedQueryOptions } from "../feed-query";

export function useNotifications(botId?: string) {
  const client = useQueryClient();
  const page = useInfiniteQuery({ queryKey: ["notifications", botId ?? "all"],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => listNotifications(botId, pageParam),
    getNextPageParam: (data) => data.nextCursor ?? undefined,
  });
  const health = useQuery({ queryKey: ["worker-status"], queryFn: workerStatus, refetchInterval: 10_000 });
  const bots = useQuery({ queryKey: queryKeys.bots, queryFn: listBots, enabled: botId === undefined, staleTime: FEED_STALE_MS, refetchOnReconnect: false });
  const mark = useMutation({ mutationFn: ({ id, read }: { id: string; read: boolean }) => markNotification(id, read), onSuccess: () => client.invalidateQueries({ queryKey: ["notifications"] }) });
  return { page, health, bots: bots.data ?? [], mark, refresh: () => { void page.refetch(); void health.refetch(); } };
}

export function useRoutineCompletions(enabled: boolean) {
  const client = useQueryClient();
  const pending = useQuery({ queryKey: queryKeys.routineCompletions, queryFn: listRoutineCompletions, enabled, ...useFeedQueryOptions() });
  const confirm = useMutation({ mutationFn: confirmRoutineCompletion, onSettled: () => client.invalidateQueries({ queryKey: ["notifications"] }) });
  return { pending, confirm };
}

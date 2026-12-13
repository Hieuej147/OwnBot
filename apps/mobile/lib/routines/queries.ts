import { queryKeys } from "@ownbot/client-core";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { useSession } from "../session/session";
import { listRoutineRuns, listRoutines, listWaits, readAccountTimezone } from "./api";
import { runsPollMs } from "./form";

const routinesKey = ["routines"] as const;

export function useRoutines() {
  const { request, foreground } = useSession();
  return useQuery({ queryKey: routinesKey, enabled: !!foreground, refetchOnMount: "always", queryFn: ({ signal }) => listRoutines(request, signal) });
}

/** Requests that a bot paused until one of its routines runs. */
export function useWaits(botId: string) {
  const { request, foreground } = useSession();
  const query = useQuery({ queryKey: [...routinesKey, "waits"], enabled: !!foreground, refetchOnMount: "always", queryFn: ({ signal }) => listWaits(request, signal) });
  return query.data?.filter((wait) => wait.botId === botId) ?? [];
}

export function useRoutineRuns(id: string) {
  const { request, foreground } = useSession();
  return useInfiniteQuery({
    queryKey: [...routinesKey, id, "runs"], enabled: !!foreground, refetchOnMount: "always", initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) => listRoutineRuns(request, id, pageParam, signal), getNextPageParam: (page) => page.nextCursor ?? undefined,
    refetchInterval: ({ state }) => runsPollMs(state.data?.pages),
  });
}

export function useAccountTimezone() {
  const { request, foreground } = useSession();
  return useQuery({ queryKey: queryKeys.accountTimezone, enabled: !!foreground, queryFn: ({ signal }) => readAccountTimezone(request, signal) });
}

export function useRoutinesChanged() {
  const client = useQueryClient();
  return useCallback(() => client.invalidateQueries({ queryKey: routinesKey }), [client]);
}

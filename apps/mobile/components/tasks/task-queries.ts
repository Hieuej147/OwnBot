import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useIsFocused } from "expo-router";
import { taskKeys } from "@ownbot/client-core";
import type { TaskActionInput, TaskScope } from "@ownbot/contracts";
import { foregroundRequest } from "../../lib/api/host";
import { useSession } from "../../lib/session/session";
import { readTasks, updateTask } from "../../lib/tasks/api";

export function useTaskHost() {
  const session = useSession();
  const focused = useIsFocused();
  return { ...session, enabled: focused && !!session.foreground };
}

export function useTasks(scope: TaskScope, show = true) {
  const { request, foreground, enabled } = useTaskHost();
  return useQuery({ queryKey: taskKeys.list(scope), enabled: enabled && show, refetchInterval: enabled && show ? 30_000 : false,
    queryFn: ({ signal }) => readTasks(foregroundRequest(request, foreground!), scope, signal) });
}

export function useTaskAction() {
  const client = useQueryClient();
  const { request, foreground } = useTaskHost();
  return useMutation({
    mutationFn: ({ id, input }: { id: string; input: TaskActionInput }) => updateTask(foregroundRequest(request, foreground!), id, input),
    onSettled: () => client.invalidateQueries({ queryKey: taskKeys.all }),
  });
}

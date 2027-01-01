import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { taskKeys } from "@ownbot/client-core";
import type { TaskActionInput, TaskScope } from "@ownbot/contracts";
import { actOnTask, addTask, listTasks, readTask } from "../../api/tasks";

import { useFeedQueryOptions } from "../feed-query";

export function useTasks(scope: TaskScope, enabled = true) {
  return useQuery({ queryKey: taskKeys.list(scope), queryFn: () => listTasks(scope), enabled, ...useFeedQueryOptions() });
}

export function useTask(id: string) {
  return useQuery({ queryKey: taskKeys.detail(id), queryFn: () => readTask(id), retry: false, ...useFeedQueryOptions() });
}

export function useCreateTask() {
  const client = useQueryClient();
  return useMutation({ mutationFn: addTask, onSuccess: (detail) => {
    client.setQueryData(taskKeys.detail(detail.task.id), detail);
    void client.invalidateQueries({ queryKey: taskKeys.all });
  } });
}

export function useTaskAction() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ id, input }: { id: string; input: TaskActionInput }) => actOnTask(id, input),
    onSettled: () => client.invalidateQueries({ queryKey: taskKeys.all }),
  });
}

export { actOnTask };

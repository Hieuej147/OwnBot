import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { taskKeys } from "@ownbot/client-core";
import type { Task, TaskActionInput, TaskScope } from "@ownbot/contracts";
import { actOnTask, addTask, listTasks, readTask } from "../../api/tasks";
import { stopRun } from "../../api/stop-run";

export function useTasks(scope: TaskScope) {
  return useQuery({ queryKey: taskKeys.list(scope), queryFn: () => listTasks(scope), refetchInterval: 30_000 });
}

export function useTask(id: string) {
  return useQuery({ queryKey: taskKeys.detail(id), queryFn: () => readTask(id), retry: false, refetchInterval: 30_000 });
}

export function useCreateTask() {
  const client = useQueryClient();
  return useMutation({ mutationFn: addTask, onSuccess: (detail) => {
    client.setQueryData(taskKeys.detail(detail.task.id), detail);
    void client.invalidateQueries({ queryKey: taskKeys.all });
  } });
}

export function useTaskAction(task: Task) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (action: TaskActionInput | { action: "stop" }) => {
      if (action.action === "stop") {
        if (task.activeRunId) await stopRun(task.threadId, task.activeRunId);
      } else await actOnTask(task.id, action);
    },
    onSettled: () => { void client.invalidateQueries({ queryKey: taskKeys.all }); },
  });
}

export { actOnTask };

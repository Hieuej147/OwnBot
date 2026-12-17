import { taskApiPath } from "@ownbot/client-core";
import { TaskDetailSchema, TaskListSchema, type CreateTaskInput, type TaskActionInput, type TaskScope } from "@ownbot/contracts";
import type { HostRequest } from "../api/host";
import { hostEmpty, hostJson, jsonInit } from "../api/json";

export function readTasks(request: HostRequest, scope: TaskScope, signal: AbortSignal) {
  return hostJson(request, `${taskApiPath()}?scope=${scope}`, TaskListSchema, { signal });
}

export function readTask(request: HostRequest, id: string, signal: AbortSignal) {
  return hostJson(request, taskApiPath(id), TaskDetailSchema, { signal });
}

export function createTask(request: HostRequest, input: CreateTaskInput) {
  return hostJson(request, taskApiPath(), TaskDetailSchema, jsonInit("POST", input));
}

export function updateTask(request: HostRequest, id: string, input: TaskActionInput) {
  return hostEmpty(request, `${taskApiPath(id)}/actions`, jsonInit("POST", input));
}

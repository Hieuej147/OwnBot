import { TaskDetailSchema, TaskListSchema, type CreateTaskInput, type TaskActionInput, type TaskScope } from "@ownbot/contracts";
import { taskApiPath } from "@ownbot/client-core";
import { apiJson, apiNoContent } from "./client";

const post = (body: object) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

export async function listTasks(scope: TaskScope) {
  return TaskListSchema.parse(await apiJson<unknown>(`${taskApiPath()}?scope=${scope}`));
}

export async function readTask(id: string) {
  return TaskDetailSchema.parse(await apiJson<unknown>(taskApiPath(id)));
}

export async function addTask(input: CreateTaskInput) {
  return TaskDetailSchema.parse(await apiJson<unknown>(taskApiPath(), post(input)));
}

export async function actOnTask(id: string, input: TaskActionInput) {
  await apiNoContent(`${taskApiPath(id)}/actions`, post(input));
}

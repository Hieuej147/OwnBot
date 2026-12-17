import type { CreateTaskInput, TaskActionInput, TaskScope } from "@ownbot/contracts";
import { applyTaskAction, createTask, getTask, listTasks, listTaskUpdates, listThreadArtifacts, type Db } from "@ownbot/db";

export class TaskError extends Error {
  constructor(readonly code: "not_found" | "task_conflict") {
    super(code);
  }
}

export function createTaskService(db: Db) {
  async function requireTask(userId: string, taskId: string) {
    const task = await getTask(db, { userId, taskId });
    if (!task) throw new TaskError("not_found");
    return task;
  }

  return {
    requireTask,
    list: (userId: string, scope: TaskScope) => listTasks(db, userId, scope),
    async create(userId: string, input: CreateTaskInput) {
      const task = await createTask(db, { userId, ...input, botId: input.botId.toLowerCase() });
      if (!task) throw new TaskError("not_found");
      return { task, updates: [], resources: [] };
    },
    async detail(userId: string, taskId: string) {
      const task = await requireTask(userId, taskId);
      const [updates, resources] = await Promise.all([listTaskUpdates(db, { userId, taskId }), listThreadArtifacts(db, { userId, threadId: task.threadId })]);
      return { task, updates, resources };
    },
    async action(userId: string, taskId: string, input: TaskActionInput) {
      const status = await applyTaskAction(db, { userId, taskId }, input);
      if (status !== "ok") throw new TaskError(status);
    },
  };
}
export type TaskService = ReturnType<typeof createTaskService>;

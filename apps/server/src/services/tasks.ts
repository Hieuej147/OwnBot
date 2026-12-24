import type { CreateTaskInput, RunScope, TaskActionInput, TaskScope } from "@ownbot/contracts";
import { applyTaskAction, createTask, getTask, listTaskFileSummaries, listTasks, listTaskUpdates, listThreadArtifacts, type Db } from "@ownbot/db";

export class TaskError extends Error {
  constructor(readonly code: "not_found" | "task_conflict") {
    super(code);
  }
}

export function createTaskService(db: Db, stopLocal?: (scope: RunScope) => void) {
  async function requireTask(userId: string, taskId: string) {
    const task = await getTask(db, { userId, taskId });
    if (!task) throw new TaskError("not_found");
    return task;
  }

  return {
    requireTask,
    async list(userId: string, scope: TaskScope) {
      const { tasks } = await listTasks(db, userId, scope);
      const summaries = await listTaskFileSummaries(db, userId, tasks.map(({ threadId }) => threadId));
      return { tasks: tasks.map((task) => ({ ...task, fileSummary: summaries.get(task.threadId) ?? { files: [], total: 0 } })) };
    },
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
      const action = input.action === "retry" && input.runId ? { ...input, runId: input.runId.toLowerCase() } : input;
      const result = await applyTaskAction(db, { userId, taskId }, action);
      if (typeof result === "string") throw new TaskError(result);
      for (const scope of result.stopping) stopLocal?.(scope);
    },
  };
}
export type TaskService = ReturnType<typeof createTaskService>;

import { PLAN_PART_NAME } from "./resume-fold.ts";
import { PlanActivitySchema, type Task, type TaskScope } from "@ownbot/contracts";

export const taskKeys = {
  all: ["tasks"] as const,
  list: (scope: TaskScope) => ["tasks", "list", scope] as const,
  detail: (id: string) => ["tasks", id] as const,
};

export const taskApiPath = (id?: string) => id === undefined ? "/api/tasks" : `/api/tasks/${encodeURIComponent(id)}`;

export const taskScopes = [
  { value: "active", label: "All" }, { value: "scheduled", label: "Scheduled" },
  { value: "done", label: "Done" }, { value: "archived", label: "Archived" },
] as const;

export const taskStatusLabels: Record<Task["status"], string> = {
  needs_input: "Needs input", working: "Working", review: "Ready for review",
  idle: "Idle", done: "Done", cancelled: "Cancelled",
};

export function groupTasks(tasks: readonly Task[]) {
  return (["needs_input", "working", "review", "idle", "done", "cancelled"] as const)
    .map((status) => ({ status, label: taskStatusLabels[status], tasks: tasks.filter((task) => task.status === status) }));
}

export function taskHasNewActivity(task: Pick<Task, "lastActivityAt" | "seenAt">): boolean {
  return task.seenAt === null || task.lastActivityAt > task.seenAt;
}

export function latestTaskPlan(messages: readonly { content: readonly unknown[] }[]) {
  for (const message of [...messages].reverse()) {
    for (const part of [...message.content].reverse()) {
      if (!part || typeof part !== "object" || !("type" in part) || part.type !== "data" ||
        !("name" in part) || part.name !== PLAN_PART_NAME || !("data" in part)) continue;
      const plan = PlanActivitySchema.safeParse(part.data);
      if (plan.success) return plan.data;
    }
  }
}

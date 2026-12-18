import { PLAN_PART_NAME } from "./resume-fold.ts";
import { PlanActivitySchema, type Task, type TaskScope } from "@ownbot/contracts";

export const taskKeys = {
  all: ["tasks"] as const,
  list: (scope: TaskScope) => ["tasks", "list", scope] as const,
  detail: (id: string) => ["tasks", id] as const,
};

export const taskApiPath = (id?: string) => id === undefined ? "/api/tasks" : `/api/tasks/${encodeURIComponent(id)}`;

export const taskTabs = [
  { value: "active", label: "Active" }, { value: "up_next", label: "Up next" },
] as const;

export const taskStatusLabels: Record<Task["status"], string> = {
  saved: "Up next", resolved: "Resolved", needs_input: "Needs input", working: "Working",
  ready_for_review: "Ready for review", failed: "Failed",
};

export function groupTasks(tasks: readonly Task[]) {
  return (["ready_for_review", "needs_input", "working", "failed"] as const)
    .map((status) => ({ status, label: taskStatusLabels[status], tasks: tasks.filter((task) => task.status === status) }))
    .filter((group) => group.tasks.length > 0);
}

export const taskSorts = [{ value: "recent", label: "Recent activity" }, { value: "newest", label: "Newest" }] as const;
export type TaskSort = (typeof taskSorts)[number]["value"];

export function filterTasks(tasks: readonly Task[], search: string, sort: TaskSort) {
  const title = search.trim().toLocaleLowerCase();
  const by = sort === "newest" ? "createdAt" : "lastActivityAt";
  return tasks.filter((task) => task.title.toLocaleLowerCase().includes(title))
    .sort((a, b) => b[by].localeCompare(a[by]) || b.id.localeCompare(a.id));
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

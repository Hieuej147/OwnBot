import { PLAN_PART_NAME } from "./resume-fold.ts";
import { PlanActivitySchema, TaskCreateToolResultSchema, storedCallTarget, type BotRecord, type Task, type TaskReport, type TaskScope } from "@ownbot/contracts";

export function canRunTasks(bot: { runtime?: Pick<BotRecord["runtime"], "kind"> | undefined }): boolean {
  return bot.runtime?.kind === "cli";
}

export function readTaskCreateResult(part: { toolName: string; argsText?: string; result?: unknown; isError?: boolean }) {
  if (part.isError || storedCallTarget({ name: part.toolName, arguments: part.argsText ?? "" }).name !== "task_create") return;
  let result = part.result;
  if (typeof result === "string") {
    try { result = JSON.parse(result); } catch { return; }
  }
  return TaskCreateToolResultSchema.safeParse(result).data;
}

type ShownMessage = { id: string; createdAt: Date };

function messageAtOrBefore(shown: readonly ShownMessage[], createdAt: string): string | null {
  const time = Date.parse(createdAt);
  for (let index = shown.length - 1; index >= 0; index--) {
    const message = shown[index]!;
    if (message.createdAt.getTime() <= time) return message.id;
  }
  return null;
}

/** Anchor items after the last qualifying message in display order, or before the first at null. */
export function timedItemsByMessage<T extends { createdAt: string }>(
  items: readonly T[] | undefined,
  shown: readonly ShownMessage[],
) {
  const groups = new Map<string | null, T[]>();
  for (const item of items ?? []) {
    const anchor = messageAtOrBefore(shown, item.createdAt);
    const group = groups.get(anchor) ?? [];
    group.push(item);
    groups.set(anchor, group);
  }
  return groups;
}

/** Follow stored parents when a tool or reasoning row was folded into another message. */
export function taskReportsByMessage(
  reports: readonly TaskReport[] | undefined,
  shown: readonly ShownMessage[],
  stored: readonly { id: string; parentId: string | null }[] | undefined,
) {
  const groups = new Map<string | null, TaskReport[]>();
  if (!reports?.length) return groups;
  const visible = new Set(shown.map(({ id }) => id));
  const parents = new Map(stored?.map(({ id, parentId }) => [id, parentId]));
  for (const report of reports) {
    let anchor = report.afterMessageId;
    const visited = new Set<string>();
    while (anchor && !visible.has(anchor)) {
      if (visited.has(anchor) || !parents.has(anchor)) {
        anchor = messageAtOrBefore(shown, report.createdAt);
        break;
      }
      visited.add(anchor);
      anchor = parents.get(anchor) ?? null;
    }
    const group = groups.get(anchor) ?? [];
    group.push(report);
    groups.set(anchor, group);
  }
  return groups;
}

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
  ready_for_review: "Ready for review", failed: "Failed", stopped: "Stopped",
};

export function taskWaitingLabel(task: Pick<Task, "activeRunId" | "continueAt">, now = new Date(), locale?: string): string | undefined {
  if (!task.continueAt || task.activeRunId) return;
  const wake = new Date(task.continueAt);
  const today = wake.toDateString() === now.toDateString();
  const time = wake.toLocaleString(locale, {
    hour: "numeric", minute: "2-digit",
    ...(today ? {} : { weekday: "short", month: "short", day: "numeric" }),
    ...(wake.getFullYear() !== now.getFullYear() ? { year: "numeric" } : {}),
  });
  return `Waiting until ${time}`;
}

export function taskContinuation(task: Pick<Task, "archivedAt" | "activeRunId" | "continueAt" | "continueNote" | "next">) {
  const waiting = task.archivedAt ? undefined : taskWaitingLabel(task);
  return { waiting, note: waiting ? task.continueNote ?? task.next : task.next };
}

export function groupTasks(tasks: readonly Task[]) {
  return (["ready_for_review", "needs_input", "working", "failed", "stopped"] as const)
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

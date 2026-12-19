import { taskStatusLabels } from "@ownbot/client-core";
import type { TaskDisplayStatus } from "@ownbot/contracts";

export function TaskStatus({ status }: { status: TaskDisplayStatus }) {
  const color = status === "needs_input" ? "text-amber-700 dark:text-amber-400"
    : status === "working" ? "text-blue-700 dark:text-blue-400"
    : status === "failed" ? "text-destructive"
    : status === "ready_for_review" || status === "resolved" ? "text-success" : "text-muted-foreground";
  return <span key={status} className={"task-status font-medium " + color} data-status={status}>{taskStatusLabels[status]}</span>;
}

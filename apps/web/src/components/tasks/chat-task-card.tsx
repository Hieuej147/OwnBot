import { Link } from "react-router-dom";
import { taskWaitingLabel } from "@ownbot/client-core";
import type { TaskReport } from "@ownbot/contracts";
import { isNotFound } from "../../lib/api-errors";
import { taskPath } from "../../app/routes";
import { useTask, useTaskAction } from "../../lib/tasks/queries";
import { Button } from "../ui/button";
import { TaskStatus } from "./task-status";

const card = "my-2 max-w-lg space-y-2 rounded-xl border border-border bg-card p-3 text-sm";

export function ChatTaskCard({ id }: { id: string }) {
  const detail = useTask(id);
  const action = useTaskAction();
  const task = detail.data?.task;
  if (isNotFound(detail.error)) return <p className="my-2 text-sm text-muted-foreground">Task is no longer available</p>;
  if (!task) return <p role="status" className="my-2 text-sm text-muted-foreground">{detail.isError ? "Could not load this task" : "Loading task…"}</p>;
  const waiting = task.status === "working" ? taskWaitingLabel(task) : undefined;
  return <section aria-label="Task" className={card}>
    <Link to={taskPath(id)} className="block break-words font-semibold hover:underline">{task.title}</Link>
    <p>{waiting ?? <TaskStatus status={task.status} />}</p>
    {task.next && <p className="break-words text-muted-foreground">{task.next}</p>}
    {task.state === "saved" && !task.archivedAt && <Button size="sm" disabled={action.isPending}
      onClick={() => action.mutate({ id, input: { action: "start" } })}>Start</Button>}
    {action.isError && <p role="alert" className="text-destructive">Could not start the task.</p>}
  </section>;
}

export function ChatTaskReports({ reports }: { reports: readonly TaskReport[] | undefined }) {
  return reports?.map((report) => <section key={report.seq} className={card} aria-label="Task report">
    <p className="break-words font-semibold">{report.title}</p>
    <p><TaskStatus status={report.status} /></p>
    <p className="break-words text-muted-foreground">{report.preview}</p>
    <Link to={taskPath(report.taskId)} className="font-medium underline underline-offset-2">Open task</Link>
  </section>);
}

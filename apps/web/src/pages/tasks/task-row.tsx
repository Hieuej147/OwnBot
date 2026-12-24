import { IconCheck, IconDots } from "@tabler/icons-react";
import { motion } from "motion/react";
import { useId } from "react";
import { Link } from "react-router-dom";
import { taskContinuation, taskHasNewActivity } from "@ownbot/client-core";
import type { Task, TaskActionInput } from "@ownbot/contracts";
import type { BotRecord } from "../../lib/bots/types";
import { taskPath } from "../../app/routes";
import { Avatar } from "../../components/bots/bot-avatar";
import { FileThumbnail, FileTypeIcon } from "../../components/files/file-thumbnail";
import { Button } from "../../components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../../components/ui/dropdown-menu";
import { TaskStatus } from "../../components/tasks/task-status";

export function TaskRow({ task, bots, checking, busy, reduced, onAction, onCheck }: {
  task: Task;
  bots: readonly BotRecord[];
  checking: boolean;
  busy: boolean;
  reduced: boolean;
  onAction: (action: TaskActionInput) => void;
  onCheck: () => void;
}) {
  const bot = bots.find(({ id }) => id === task.botId);
  const suggestedBy = bots.find(({ id }) => id === task.suggestedByBotId);
  const mayCheck = task.state === "open" && !task.archivedAt;
  const saved = task.state === "saved" && !task.archivedAt;
  const unread = taskHasNewActivity(task);
  const continuation = taskContinuation(task);
  const waiting = !checking && mayCheck ? continuation.waiting : undefined;
  const statusId = useId();
  const files = task.fileSummary?.files ?? [];
  const extraFiles = (task.fileSummary?.total ?? 0) - files.length;
  const context = [task.routineName, task.state === "saved" && task.source !== "person"
    ? "Suggested by " + (suggestedBy?.name ?? "a bot") : null].filter(Boolean).join(" · ");
  return <motion.li layout={reduced ? false : "position"} layoutId={reduced ? undefined : task.id}
    transition={{ duration: 0.18 }} className="task-row flex min-w-0 items-center gap-2 rounded-xl px-2 transition-colors hover:bg-muted/55">
    {mayCheck && <Button variant="ghost" size="icon" role="checkbox" aria-label={"Mark " + task.title + " as done"}
      aria-checked={checking} disabled={busy || checking} onClick={onCheck} className="group shrink-0 rounded-full">
      <span className="task-check grid size-5 place-items-center rounded-full border border-muted-foreground/60 text-success">
        {checking && <IconCheck className="size-4" />}
      </span>
    </Button>}
    <div className="min-w-0 flex-1 py-3">
      <Link to={taskPath(task.id)} className="grid gap-0.5" aria-label={task.title} aria-describedby={statusId}>
        <span className="truncate text-sm font-semibold sm:text-base">{task.title}</span>
        <span id={statusId} className="truncate text-sm text-muted-foreground">
          {(!waiting || task.status === "needs_input") && <>
            <TaskStatus status={checking ? "resolved" : task.status} />{task.next && !checking && " · " + task.next}
          </>}
          {waiting && task.status !== "needs_input" && waiting}
        </span>
        {waiting && task.status === "needs_input" && <span className="truncate text-sm text-muted-foreground">{waiting}</span>}
        {waiting && <span className="truncate text-sm text-muted-foreground">{continuation.note}</span>}
        {context && <span className="truncate text-xs text-muted-foreground">{context}</span>}
      </Link>
      {files.length > 0 && <ul aria-label="Task files" className="mt-1.5 flex flex-wrap items-center gap-1">
        {files.map((file) => <li key={file.artifactId} className="min-w-0 max-w-full">
          <Link to={taskPath(task.id, file.artifactId)} title={file.name}
            className="flex max-w-36 items-center gap-1.5 rounded-md border border-border bg-background px-1.5 py-1 text-xs hover:bg-muted">
            {file.mediaType.startsWith("image/") || /\.svg$/i.test(file.name)
              ? <span className="size-4 shrink-0 overflow-hidden rounded-sm"><FileThumbnail file={{ ...file, id: file.artifactId }} compact /></span>
              : <FileTypeIcon file={file} className="size-4 shrink-0" />}
            <span className="truncate">{file.name}</span>
          </Link>
        </li>)}
        {extraFiles > 0 && <li className="px-1 text-xs text-muted-foreground" aria-label={`${extraFiles} more files`}>+{extraFiles}</li>}
      </ul>}
    </div>
    {bot && <span title={bot.name} aria-label={bot.name}><Avatar bot={bot} size="sm" className="size-8" /></span>}
    <span aria-label={unread ? "Unread activity" : undefined} role={unread ? "img" : undefined}
      className={"size-1.5 shrink-0 rounded-full " + (unread ? "bg-primary" : "")} />
    {waiting && <>
      <Button size="sm" variant="outline" disabled={busy} onClick={() => onAction({ action: "continue" })}>Continue now</Button>
      <Button size="sm" variant="ghost" disabled={busy} onClick={() => onAction({ action: "stop" })}>Stop</Button>
    </>}
    {saved && <>
      <Button size="sm" variant="outline" disabled={busy} onClick={() => onAction({ action: "start" })}>Start</Button>
      <DropdownMenu>
        <DropdownMenuTrigger render={<Button variant="ghost" size="icon-sm" aria-label={"Options for " + task.title} />}><IconDots /></DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem variant="destructive" disabled={busy} onClick={() => onAction({ action: "delete" })}>Delete</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </>}
  </motion.li>;
}

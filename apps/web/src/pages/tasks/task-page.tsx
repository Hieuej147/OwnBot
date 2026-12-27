import { useEffect, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { IconArrowLeft, IconDots, IconLayoutSidebarRight } from "@tabler/icons-react";
import { taskHasNewActivity, taskWaitingLabel } from "@ownbot/client-core";
import { TASK_TITLE_LIMIT, type TaskActionInput } from "@ownbot/contracts";
import { readTaskFile, taskPath, withoutTaskFile } from "../../app/routes";
import { useAppFrame } from "../../app/use-app-frame";
import Chat from "../../components/chat/chat";
import ChatWorkspace from "../../components/chat/chat-workspace";
import { OpenFileTabContext } from "../../components/chat/file-tabs-context";
import { Button } from "../../components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "../../components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../../components/ui/dropdown-menu";
import { IconButton } from "../../components/ui/icon-button";
import { Sheet, SheetContent } from "../../components/ui/sheet";
import { useMediaQuery } from "../../hooks/use-media-query";
import { artifactContentUrl, artifactPreviewPath } from "../../lib/chat/artifacts";
import { actOnTask, useTask, useTaskAction } from "../../lib/tasks/queries";
import { TaskSidePanel, useTaskSidePanel } from "./task-side-panel";
import { TaskFailedNotice } from "./task-failed-notice";
import { TaskStatus } from "../../components/tasks/task-status";
import { useDoneToast } from "../../components/tasks/use-done-toast";

export function TaskPage({ id }: { id: string }) {
  const detail = useTask(id);
  const { bots, motionFor, now } = useAppFrame();
  const navigate = useNavigate();
  const wide = useMediaQuery("(min-width: 1024px)");
  const [details, setDetails] = useState(false);
  const panel = useTaskSidePanel(setDetails);
  const { openFile, reset } = panel;
  const { pathname, search, hash } = useLocation();
  useEffect(() => reset(), [id, reset]);
  useEffect(() => {
    const fileId = readTaskFile(search);
    if (fileId === null || detail.data?.task.id !== id) return;
    const file = detail.data.resources.find(({ artifactId }) => artifactId === fileId);
    if (!file && detail.isFetching) return;
    if (file) openFile({ ...file, previewPath: artifactPreviewPath(file.artifactId), downloadHref: artifactContentUrl(file.artifactId) });
    navigate({ pathname, search: withoutTaskFile(search), hash }, { replace: true });
  }, [detail.data, detail.isFetching, hash, id, navigate, openFile, pathname, search]);
  const [renaming, setRenaming] = useState(false);
  const [title, setTitle] = useState("");
  const action = useTaskAction();
  const showDone = useDoneToast();
  const task = detail.data?.task;
  const bot = bots?.find((candidate) => candidate.id === task?.botId);
  const activityAt = task?.lastActivityAt;
  const unseen = task && taskHasNewActivity(task);
  const busy = action.isPending;
  const canEdit = !!task && !task.archivedAt;
  const waiting = task && canEdit ? taskWaitingLabel(task) : undefined;
  useEffect(() => {
    if (activityAt && unseen) void actOnTask(id, { action: "seen", through: activityAt }).catch(() => undefined);
  }, [activityAt, id, unseen]);

  function apply(input: TaskActionInput, onSuccess?: () => void) {
    action.mutate({ id, input }, { onSuccess });
  }

  return <main className="flex min-h-0 min-w-0 flex-1 flex-col">
    <header className="flex min-h-14 shrink-0 flex-wrap items-center gap-2 border-b border-border px-3 py-2 sm:gap-3 sm:px-4">
      <Link to={taskPath()} aria-label="Back to Tasks" className="grid size-9 shrink-0 place-items-center rounded-full hover:bg-muted"><IconArrowLeft size={20} /></Link>
      <div className="min-w-0 flex-1">
        <h1 className="truncate font-semibold">{task?.title ?? "Task"}</h1>
        {task && <div className="text-xs text-muted-foreground">
          {(!waiting || task.status === "needs_input") && <TaskStatus status={task.status} />}{task.archivedAt && " · Archived"}
          {waiting && (task.status === "needs_input" ? <p>{waiting}</p> : waiting)}
          {waiting && <p className="break-words">{task.continueNote ?? task.next}</p>}
          {task.status === "needs_input" && task.next && <p className="break-words">{task.next}</p>}
        </div>}
      </div>
      {task && <>
        {waiting && <Button size="sm" variant="outline" disabled={busy} onClick={() => apply({ action: "continue" })}>Continue now</Button>}
        {canEdit && task.state === "open" && <Button size="sm" disabled={busy} onClick={() => apply({ action: "done" }, () => showDone(() => apply({ action: "reopen" })))}>Mark as done</Button>}
        {canEdit && task.state === "saved" && <Button size="sm" disabled={busy} onClick={() => apply({ action: "start" })}>Start</Button>}
        <IconButton label="Task details" icon={<IconLayoutSidebarRight />} aria-expanded={details} onClick={() => setDetails(!details)} />
        <DropdownMenu>
          <DropdownMenuTrigger render={<Button variant="ghost" size="icon" aria-label="Task options" />}><IconDots /></DropdownMenuTrigger>
          <DropdownMenuContent>
            {canEdit && <>
              <DropdownMenuItem disabled={busy} onClick={() => { setTitle(task.title); setRenaming(true); }}>Rename</DropdownMenuItem>
              <DropdownMenuItem disabled={busy} onClick={() => apply({ action: "archive" })}>Archive</DropdownMenuItem>
              {(task.activeRunId || waiting) && <DropdownMenuItem disabled={busy} onClick={() => apply({ action: "stop" })}>Stop</DropdownMenuItem>}
              {task.state === "done" && <DropdownMenuItem disabled={busy} onClick={() => apply({ action: "reopen" })}>Reopen</DropdownMenuItem>}
            </>}
            {task.archivedAt && <DropdownMenuItem disabled={busy} onClick={() => apply({ action: "unarchive" })}>Unarchive</DropdownMenuItem>}
            {task.state === "saved" && <DropdownMenuItem variant="destructive" disabled={busy}
              onClick={() => apply({ action: "delete" }, () => navigate(taskPath()))}>Delete</DropdownMenuItem>}
          </DropdownMenuContent>
        </DropdownMenu>
      </>}
    </header>
    {action.isError && <p role="alert" className="p-3 text-sm text-destructive">Could not update the task.</p>}
    {detail.isError ? <p role="alert" className="p-4">Could not open this task. <Button size="sm" onClick={() => void detail.refetch()}>Retry</Button></p>
      : task && bot && detail.data ? <ChatWorkspace key={task.threadId} botId={bot.id} draftKey={task.threadId} initialThreadId={task.threadId}>
        <OpenFileTabContext.Provider value={panel.openFile}><div className="flex min-h-0 flex-1">
          {task.state === "saved" ? <div className="min-w-0 flex-1 overflow-y-auto p-5">
            <p className="mx-auto max-w-2xl whitespace-pre-wrap break-words text-sm">{task.brief}</p>
          </div> : <Chat bot={bot} motion={motionFor(bot, now)} threadId={task.threadId} taskThread readOnly={!!task.archivedAt}
            taskFailure={canEdit && task.status === "failed" && task.latestRunId && <TaskFailedNotice bot={bot} reason={task.next} busy={busy}
              onRetry={() => apply({ action: "retry", runId: task.latestRunId! })} />} />}
          {details && wide && <TaskSidePanel detail={detail.data} panel={panel} wide onClose={() => setDetails(false)} />}
          {!wide && <Sheet open={details} onOpenChange={setDetails}>
            <SheetContent side="right" title="Task details" className="task-overlay p-0">
              <TaskSidePanel detail={detail.data} panel={panel} wide={false} onClose={() => setDetails(false)} />
            </SheetContent>
          </Sheet>}
        </div></OpenFileTabContext.Provider>
      </ChatWorkspace> : <p role="status" className="p-4">Opening task…</p>}
    <Dialog open={renaming} onOpenChange={setRenaming}>
      <DialogContent className="task-overlay">
        <DialogTitle>Rename task</DialogTitle>
        <form className="grid gap-3" onSubmit={(event) => {
          event.preventDefault();
          if (title.trim()) apply({ action: "rename", title }, () => setRenaming(false));
        }}>
          <input aria-label="Task title" required value={title} maxLength={TASK_TITLE_LIMIT} autoFocus
            className="rounded-md border border-input bg-background p-2" onChange={(event) => setTitle(event.target.value)} />
          {action.isError && <p role="alert" className="text-destructive">Could not save the title.</p>}
          <Button type="submit" disabled={!title.trim() || busy}>Save title</Button>
        </form>
      </DialogContent>
    </Dialog>
  </main>;
}

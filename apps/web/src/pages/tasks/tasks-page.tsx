import { useAuiState } from "@assistant-ui/react";
import { useEffect, useId, useMemo, useState, type ReactNode } from "react";
import { Link, useNavigate } from "react-router-dom";
import { IconMenu2 } from "@tabler/icons-react";
import { groupTasks, latestTaskPlan, taskHasNewActivity, taskScopes, taskStatusLabels } from "@ownbot/client-core";
import { CreateTaskInputSchema, type TaskScope } from "@ownbot/contracts";
import { taskPath } from "../../app/routes";
import { useAppFrame } from "../../app/use-app-frame";
import Chat from "../../components/chat/chat";
import ChatWorkspace from "../../components/chat/chat-workspace";
import { PlanCard } from "../../components/chat/plan-card";
import { Button } from "../../components/ui/button";
import { IconButton } from "../../components/ui/icon-button";
import { artifactContentUrl } from "../../lib/chat/artifacts";
import { actOnTask, useCreateTask, useTask, useTaskAction, useTasks } from "../../lib/tasks/queries";
import { useChatHistory } from "../../lib/threads/queries";

const fieldClass = "w-full rounded-md border border-border bg-background px-3 py-2";

function Header({ children }: { children: ReactNode }) {
  const { openSidebar } = useAppFrame();
  return <header className="flex min-h-12 shrink-0 items-center gap-3 border-b border-border px-4">
    {openSidebar && <IconButton label="Open navigation" icon={<IconMenu2 />} onClick={openSidebar} />}
    {children}
  </header>;
}

export default function TasksPage() {
  const { bots } = useAppFrame();
  const available = bots ?? [];
  const navigate = useNavigate();
  const [scope, setScope] = useState<TaskScope>("active");
  const botField = useId();
  const [title, setTitle] = useState("");
  const [brief, setBrief] = useState("");
  const [botId, setBotId] = useState("");
  const selected = available.some((bot) => bot.id === botId) ? botId : available[0]?.id ?? "";
  const list = useTasks(scope);
  const create = useCreateTask();
  const groups = groupTasks(list.data?.tasks ?? []);
  const schedules = new Map(list.data?.schedules.map((schedule) => [schedule.id, schedule]));

  return <main className="flex min-h-0 min-w-0 flex-1 flex-col">
    <Header><h1 className="font-semibold">Tasks</h1></Header>
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto flex max-w-3xl flex-col gap-5 p-4 md:p-6">
        <form className="grid gap-3 rounded-xl border border-border bg-card p-4" onSubmit={(event) => {
          event.preventDefault();
          const input = CreateTaskInputSchema.safeParse({ title, brief, botId: selected });
          if (input.success) create.mutate(input.data, { onSuccess: ({ task }) => navigate(taskPath(task.id)) });
        }}>
          <h2 className="font-semibold">Add a task</h2>
          <label className="grid gap-1 text-sm">Title<input className={fieldClass} maxLength={200} required value={title} onChange={(event) => setTitle(event.target.value)} /></label>
          <label className="grid gap-1 text-sm">Brief<textarea className={fieldClass} maxLength={20_000} rows={3} required value={brief} onChange={(event) => setBrief(event.target.value)} /></label>
          <div className="flex flex-wrap items-end gap-3">
            <div className="grid min-w-40 flex-1 gap-1 text-sm"><label htmlFor={botField}>Bot</label><select id={botField} className={fieldClass} value={selected} onChange={(event) => setBotId(event.target.value)}>
              {available.map((bot) => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
            </select></div>
            <Button type="submit" disabled={create.isPending || !selected || !title.trim() || !brief.trim()}>Add task</Button>
          </div>
          {create.isError && <p role="alert" className="text-destructive">Could not add the task.</p>}
        </form>
        <nav className="flex flex-wrap gap-2" aria-label="Task scopes">
          {taskScopes.map(({ value, label }) => <Button key={value} size="sm" variant={scope === value ? "secondary" : "ghost"}
            aria-pressed={scope === value} onClick={() => setScope(value)}>{label}</Button>)}
        </nav>
        {list.isPending && <p role="status">Loading tasks…</p>}
        {list.isError && <p role="alert">Could not load tasks. <Button size="sm" onClick={() => void list.refetch()}>Retry</Button></p>}
        {list.data && <>
          {scope === "active" || list.data.tasks.length ? groups.filter(({ status, tasks }) =>
            scope === "active" ? status !== "done" && status !== "cancelled" : tasks.length > 0,
          ).map(({ status, label, tasks }) => <section key={status} className="grid gap-2">
            <h2 className="text-sm font-semibold">{label} <span className="text-muted-foreground">{tasks.length}</span></h2>
            {tasks.map((task) => {
              const schedule = task.scheduleId && schedules.get(task.scheduleId);
              return <Link key={task.id} to={taskPath(task.id)} className="grid gap-1 rounded-lg border border-border bg-card p-3 hover:bg-muted">
                <span className="flex items-center gap-2 font-medium">{taskHasNewActivity(task) && <span role="img" aria-label="New activity" className="size-2 rounded-full bg-primary" />}{task.title}</span>
                <span className="text-sm text-muted-foreground">{available.find(({ id }) => id === task.botId)?.name ?? "Bot"}{schedule ? ` · ${schedule.name}${schedule.enabled ? "" : " (paused)"}` : ""}</span>
              </Link>;
            })}
          </section>) : <p className="text-sm text-muted-foreground">No tasks in this view.</p>}
        </>}
      </div>
    </div>
  </main>;
}

export function TaskPage({ id }: { id: string }) {
  const detail = useTask(id);
  const { bots, motionFor, now } = useAppFrame();
  const task = detail.data?.task;
  const bot = bots?.find((candidate) => candidate.id === task?.botId);
  const activityAt = task?.lastActivityAt;
  const unseen = task && taskHasNewActivity(task);
  useEffect(() => {
    if (activityAt && unseen) void actOnTask(id, { action: "seen", through: activityAt }).catch(() => undefined);
  }, [activityAt, id, unseen]);

  return <main className="flex min-h-0 min-w-0 flex-1 flex-col">
    <Header><Link to={taskPath()} className="text-sm text-muted-foreground hover:underline">Tasks</Link><h1 className="truncate font-semibold">{task?.title ?? "Task"}</h1></Header>
    {detail.isError ? <p role="alert" className="p-4">Could not open this task. <Button size="sm" onClick={() => void detail.refetch()}>Retry</Button></p>
      : task && bot && detail.data ? <ChatWorkspace key={task.threadId} botId={bot.id} draftKey={task.threadId} initialThreadId={task.threadId}>
        <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
          <Chat bot={bot} motion={motionFor(bot, now)} threadId={task.threadId} taskThread readOnly={!!task.archivedAt || task.state === "cancelled" || task.state === "done"} />
          <TaskDetails {...detail.data} />
        </div>
      </ChatWorkspace> : <p role="status" className="p-4">Opening task…</p>}
  </main>;
}

function TaskDetails({ task, updates, resources }: NonNullable<ReturnType<typeof useTask>["data"]>) {
  const history = useChatHistory(task.threadId, true);
  const messages = useAuiState(({ thread }) => thread.messages);
  const plan = useMemo(() => latestTaskPlan(messages), [messages])
    ?? history.data?.messages.slice().reverse().find((message) => message.plan)?.plan;
  const action = useTaskAction(task);
  const [requesting, setRequesting] = useState(false);
  const [text, setText] = useState("");
  const [rename, setRename] = useState(false);
  const [title, setTitle] = useState(task.title);
  const files = new Map(resources.map((file) => [file.artifactId, file] as const));
  for (const message of history.data?.messages ?? []) {
    for (const file of message.attachments ?? []) files.set(file.artifactId, file);
  }
  const disabled = action.isPending;
  const ended = task.state === "done" || task.state === "cancelled";

  return <aside aria-label="Task details" className="max-h-[42vh] shrink-0 space-y-4 overflow-y-auto border-t border-border p-4 lg:max-h-none lg:w-88 lg:border-t-0 lg:border-l">
    <p className="text-sm font-medium">{taskStatusLabels[task.status]}</p>
    <section><h2 className="font-semibold">Summary</h2><p className="mt-1 whitespace-pre-wrap text-sm">{task.summary ?? task.brief}</p></section>
    {plan ? <PlanCard plan={plan} running={!!task.activeRunId} /> : <section><h2 className="font-semibold">Plan</h2><p className="text-sm text-muted-foreground">No plan yet.</p></section>}
    <section><h2 className="font-semibold">Updates</h2>
      {updates.length ? <ul className="mt-1 space-y-2">{updates.map((update) => <li key={update.id} className="whitespace-pre-wrap break-words text-sm">
        {update.kind === "proposed_done" && <strong className="block">Proposed result</strong>}{update.text}
      </li>)}</ul> : <p className="text-sm text-muted-foreground">No updates yet.</p>}
    </section>
    <section><h2 className="font-semibold">Resources</h2>
      {files.size ? <ul>{[...files.values()].map((file) => <li key={file.artifactId}>
        <a href={artifactContentUrl(file.artifactId)} className="break-all text-sm underline">{file.name}</a>
      </li>)}</ul> : <p className="text-sm text-muted-foreground">No files yet.</p>}
    </section>
    <div className="flex flex-wrap gap-2">
      {!task.archivedAt && task.state === "review" && <>
        <Button size="sm" disabled={disabled} onClick={() => action.mutate({ action: "done" })}>Mark as done</Button>
        <Button size="sm" variant="outline" onClick={() => setRequesting(!requesting)}>Request changes</Button>
      </>}
      {!task.archivedAt && !ended && <>
        {task.activeRunId && <Button size="sm" variant="outline" disabled={disabled} onClick={() => action.mutate({ action: "stop" })}>Stop</Button>}
        <Button size="sm" variant="outline" disabled={disabled} onClick={() => action.mutate({ action: "cancel" })}>Cancel</Button>
      </>}
      {(task.archivedAt || ended) && <Button size="sm" variant="outline" disabled={disabled} onClick={() => action.mutate({ action: "reopen" })}>Reopen</Button>}
      {!task.archivedAt && <>
        <Button size="sm" variant="ghost" onClick={() => { setTitle(task.title); setRename(!rename); }}>Rename</Button>
        <Button size="sm" variant="ghost" disabled={disabled} onClick={() => action.mutate({ action: "archive" })}>Archive</Button>
      </>}
    </div>
    {requesting && task.state === "review" && <form className="grid gap-2" onSubmit={(event) => {
      event.preventDefault();
      if (text.trim()) action.mutate({ action: "request_changes", text }, { onSuccess: () => { setText(""); setRequesting(false); } });
    }}>
      <label className="grid gap-1 text-sm">Changes to make<textarea className={fieldClass} value={text} onChange={(event) => setText(event.target.value)} maxLength={20_000} required /></label>
      <Button type="submit" size="sm" disabled={disabled || !text.trim()}>Send changes</Button>
    </form>}
    {rename && <form className="grid gap-2" onSubmit={(event) => {
      event.preventDefault();
      if (title.trim()) action.mutate({ action: "rename", title }, { onSuccess: () => setRename(false) });
    }}>
      <label className="grid gap-1 text-sm">Task title<input className={fieldClass} value={title} onChange={(event) => setTitle(event.target.value)} maxLength={200} required /></label>
      <Button type="submit" size="sm" disabled={disabled || !title.trim()}>Save title</Button>
    </form>}
    {action.isError && <p role="alert" className="text-sm text-destructive">Could not update the task.</p>}
  </aside>;
}

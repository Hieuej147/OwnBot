import { useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { IconChevronDown, IconDots, IconMenu2, IconPlus, IconSearch } from "@tabler/icons-react";
import { canRunTasks, filterTasks, groupTasks, taskSorts, taskTabs, type TaskSort } from "@ownbot/client-core";
import type { Task, TaskActionInput, TaskScope } from "@ownbot/contracts";
import { taskPath } from "../../app/routes";
import { useAppFrame } from "../../app/use-app-frame";
import { Button } from "../../components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../../components/ui/dropdown-menu";
import { IconButton } from "../../components/ui/icon-button";
import { useToastManager } from "../../components/ui/toast";
import { useMediaQuery } from "../../hooks/use-media-query";
import { useCreateTask, useTaskAction, useTasks } from "../../lib/tasks/queries";
import { useDoneToast } from "../../components/tasks/use-done-toast";
import { TaskComposer } from "./task-composer";
import { TaskRow } from "./task-row";
import "./tasks.css";

export { TaskPage } from "./task-page";

const lastBotKey = "ownbot:last-task-bot";

export default function TasksPage() {
  const { bots = [], openSidebar } = useAppFrame();
  const navigate = useNavigate();
  const toast = useToastManager();
  const showDone = useDoneToast();
  const reduced = useMediaQuery("(prefers-reduced-motion: reduce)");
  const [scope, setScope] = useState<Exclude<TaskScope, "resolved">>("active");
  const [showResolved, setShowResolved] = useState(false);
  const [composing, setComposing] = useState(false);
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<TaskSort>("recent");
  const [lastBot, setLastBot] = useState(() => {
    try { return window.localStorage.getItem(lastBotKey); } catch { return null; }
  });
  const checkingRef = useRef(new Set<string>());
  const [checking, setChecking] = useState<ReadonlyMap<string, Task>>(new Map());
  const list = useTasks(scope);
  const resolved = useTasks("resolved", scope === "active" && showResolved);
  const create = useCreateTask();
  const action = useTaskAction();
  const items = new Map((list.data?.tasks ?? []).map((task) => [task.id, task]));
  if (scope === "active") for (const [id, task] of checking) items.set(id, task);
  const visible = filterTasks([...items.values()], search, sort);
  const visibleResolved = filterTasks((resolved.data?.tasks ?? []).filter(({ id }) => !checking.has(id)), search, sort);

  async function apply(id: string, input: TaskActionInput) {
    try {
      await action.mutateAsync({ id, input });
      return true;
    } catch {
      toast.add({ title: "Could not update the task", type: "error" });
      return false;
    }
  }

  async function check(task: Task) {
    if (checkingRef.current.has(task.id)) return;
    checkingRef.current.add(task.id);
    setChecking((rows) => new Map(rows).set(task.id, task));
    const [done] = await Promise.all([
      apply(task.id, { action: "done" }),
      reduced ? undefined : new Promise<void>((resolve) => window.setTimeout(resolve, 220)),
    ]);
    checkingRef.current.delete(task.id);
    setChecking((rows) => {
      const next = new Map(rows);
      next.delete(task.id);
      return next;
    });
    if (done) showDone(() => void apply(task.id, { action: "reopen" }));
  }

  async function act(task: Task, input: TaskActionInput) {
    // A started task leaves Up next, so follow it to where it is working.
    if (await apply(task.id, input) && input.action === "start") setScope("active");
  }

  const rows = (tasks: readonly Task[]) => <ul className="grid gap-0.5">{tasks.map((task) => <TaskRow
    key={task.id} task={task} bots={bots} checking={checking.has(task.id)} reduced={reduced}
    busy={action.isPending && action.variables?.id === task.id} onCheck={() => void check(task)}
    onAction={(input) => void act(task, input)} />)}</ul>;

  return <main className="relative flex min-h-0 min-w-0 flex-1 flex-col">
    <header className="flex min-h-12 shrink-0 items-center gap-3 border-b border-border px-4">
      {openSidebar && <IconButton label="Open navigation" icon={<IconMenu2 />} onClick={openSidebar} />}
      <h1 className="flex-1 font-semibold">{scope === "archived" ? "Archived tasks" : "Tasks"}</h1>
      <DropdownMenu>
        <DropdownMenuTrigger render={<Button variant="ghost" size="icon" aria-label="Task list options" />}><IconDots /></DropdownMenuTrigger>
        <DropdownMenuContent><DropdownMenuItem onClick={() => setScope(scope === "archived" ? "active" : "archived")}>
          {scope === "archived" ? "Back to active" : "Archived"}
        </DropdownMenuItem></DropdownMenuContent>
      </DropdownMenu>
    </header>
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto grid max-w-3xl gap-7 px-4 pt-5 pb-24 md:px-6">
        <div className="flex flex-wrap items-center gap-2 border-b border-border pb-3">
          <nav aria-label="Task views" className="mr-auto flex gap-1">
            {taskTabs.map(({ value, label }) => <Button key={value} size="sm" variant={scope === value ? "secondary" : "ghost"}
              aria-pressed={scope === value} onClick={() => setScope(value)}>{label}</Button>)}
          </nav>
          <select aria-label="Sort tasks" className="h-8 rounded-md bg-background px-2 text-sm" value={sort}
            onChange={(event) => setSort(event.target.value as TaskSort)}>
            {taskSorts.map(({ value, label }) => <option value={value} key={value}>{label}</option>)}
          </select>
          <label className="flex min-w-0 items-center gap-1.5 rounded-md border border-input px-2 text-muted-foreground">
            <IconSearch className="size-4 shrink-0" aria-hidden />
            <input aria-label="Search tasks" placeholder="Search by title" className="h-8 w-28 min-w-0 text-sm text-foreground outline-none sm:w-36"
              value={search} onChange={(event) => setSearch(event.target.value)} />
          </label>
        </div>
        {list.isPending && <p role="status" className="text-muted-foreground">Loading tasks…</p>}
        {list.isError && <p role="alert">Could not load tasks. <Button size="sm" onClick={() => void list.refetch()}>Retry</Button></p>}
        {list.data && visible.length === 0 && <p className="px-2 text-sm text-muted-foreground">
          {search.trim() ? "No tasks match your search." : scope === "active" ? "Start a task with + or pick one from Up next."
            : scope === "up_next" ? "Save a task for later to see it here." : "Archive a task to set it aside."}
        </p>}
        {scope === "active" ? groupTasks(visible).map((group) => <section key={group.status}>
          <h2 className="px-2 pb-1 text-sm font-medium text-muted-foreground">{group.label} <span className="ml-1 tabular-nums">{group.tasks.length}</span></h2>
          {rows(group.tasks)}
        </section>) : rows(visible)}
        {scope === "active" && <section className="border-t border-border pt-2">
          <Button variant="ghost" className="w-full justify-between" aria-expanded={showResolved} onClick={() => setShowResolved(!showResolved)}>
            Resolved <IconChevronDown className={showResolved ? "rotate-180" : ""} />
          </Button>
          {showResolved && (resolved.isError ? <p role="alert" className="p-2">Could not load resolved tasks.</p>
            : resolved.isPending ? <p role="status" className="p-2">Loading resolved tasks…</p>
            : visibleResolved.length ? rows(visibleResolved) : <p className="p-2 text-sm text-muted-foreground">
              {search.trim() ? "No resolved tasks match your search." : "Tasks you mark as done will appear here."}
            </p>)}
        </section>}
      </div>
    </div>
    <Button size="icon-lg" aria-label="New task" className="absolute right-5 bottom-5 size-12 rounded-full shadow-lg md:right-8 md:bottom-8"
      onClick={() => setComposing(true)}><IconPlus className="size-5" /></Button>
    <TaskComposer open={composing} onClose={() => setComposing(false)} bots={bots.filter(canRunTasks)} lastBot={lastBot} onCreate={async (input) => {
      const { task } = await create.mutateAsync(input);
      setLastBot(input.botId);
      try { window.localStorage.setItem(lastBotKey, input.botId); } catch { /* The task was already saved. */ }
      if (input.start) navigate(taskPath(task.id));
      else setScope("up_next");
    }} />
  </main>;
}

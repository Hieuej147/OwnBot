import { useAuiState } from "@assistant-ui/react-native";
import { useQuery } from "@tanstack/react-query";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useMemo, useState } from "react";
import { ScrollView, Text, View } from "react-native";
import { latestTaskPlan, taskHasNewActivity, taskKeys } from "@ownbot/client-core";
import { TASK_TITLE_LIMIT, ThreadIdSchema, type Task, type TaskActionInput, type TaskDetail } from "@ownbot/contracts";
import { foregroundRequest } from "../../lib/api/host";
import { useReducedMotion } from "../../lib/avatar/use-reduced-motion";
import { readTask, updateTask } from "../../lib/tasks/api";
import { Attachments } from "../chat/attachments";
import { OpenChat } from "../chat/chat-screen";
import { PlanCard } from "../chat/plan-card";
import { IconButton, ScreenHeader } from "../inbox/screen-header";
import { Button } from "../shared/button";
import { Sheet, SheetItem, TextField } from "../shared/form";
import { SafeArea } from "../shared/safe-area";
import { TaskFailedNotice, TaskStatus } from "./task-components";
import { useTaskAction, useTaskHost } from "./task-queries";

export function TaskScreen() {
  const { taskId } = useLocalSearchParams<{ taskId: string }>();
  const id = ThreadIdSchema.safeParse(taskId).data;
  const { request, foreground, enabled } = useTaskHost();
  const router = useRouter();
  const reduced = useReducedMotion();
  const detail = useQuery({ queryKey: taskKeys.detail(id ?? ""), enabled: enabled && !!id, retry: false,
    queryFn: ({ signal }) => readTask(foregroundRequest(request, foreground!), id!, signal), refetchInterval: enabled ? 30_000 : false });
  const action = useTaskAction();
  const task = detail.data?.task;
  const activityAt = task?.lastActivityAt;
  const unseen = task && taskHasNewActivity(task);
  const busy = !enabled || action.isPending;
  useEffect(() => {
    if (id && activityAt && unseen && enabled && foreground) {
      void updateTask(foregroundRequest(request, foreground), id, { action: "seen", through: activityAt }).catch(() => undefined);
    }
  }, [activityAt, enabled, foreground, id, request, unseen]);

  function back() { if (router.canGoBack()) router.back(); else router.replace("/tasks"); }
  if (!task || !detail.data) return <SafeArea className="flex-1 bg-background">
    <ScreenHeader title="Task" back={back} />
    <Text className="px-4 text-muted-foreground">{!id || detail.isError ? "Could not open this task." : "Opening task…"}</Text>
    {id && detail.isError && <Button label="Retry" onPress={() => { if (enabled) void detail.refetch(); }} />}
  </SafeArea>;

  function apply(input: TaskActionInput, onSuccess?: () => void) {
    action.mutate({ id: task!.id, input }, { onSuccess });
  }

  const controls = <TaskControls task={task} busy={busy} reduced={reduced} apply={apply} onDelete={back}
    details={task.state === "saved" ? <TaskDetails data={detail.data} /> : <LiveTaskDetails data={detail.data} />} />;
  const error = action.isError && <Text accessibilityRole="alert" className="px-4 py-2 text-destructive">Could not update the task.</Text>;
  if (task.state === "saved") return <SafeArea className="flex-1 bg-background">
    <ScreenHeader title={task.title} back={back} subtitle={<TaskStatus status={task.status} reduced={reduced} />}>{controls}</ScreenHeader>
    <ScrollView contentContainerClassName="gap-4 px-4 py-3">
      {error}
      <Text className="text-base text-foreground">{task.brief}</Text>
    </ScrollView>
  </SafeArea>;
  return <OpenChat key={task.threadId} id={task.threadId} task={task}
    taskPanel={controls} taskSubtitle={<TaskStatus status={task.status} reduced={reduced} />}
    beforeComposer={<>{error}{task.status === "failed" && !task.archivedAt && task.latestRunId && <TaskFailedNotice reason={task.next}
      busy={busy} retry={() => apply({ action: "retry", runId: task.latestRunId! })} />}</>} />;
}

function TaskControls({ task, busy, reduced, apply, onDelete, details }: {
  task: Task;
  busy: boolean;
  reduced: boolean;
  apply: (input: TaskActionInput, onSuccess?: () => void) => void;
  onDelete: () => void;
  details: React.ReactNode;
}) {
  const [sheet, setSheet] = useState<"options" | "rename" | "details">();
  const [title, setTitle] = useState(task.title);
  function run(input: TaskActionInput, onSuccess?: () => void) {
    apply(input, () => { setSheet(undefined); onSuccess?.(); });
  }

  const open = !task.archivedAt;
  return <>
    {open && task.state === "open" && <Button label="Done" accessibilityLabel="Mark as done" disabled={busy} onPress={() => apply({ action: "done" })} />}
    {open && task.state === "saved" && <Button label="Start" disabled={busy} onPress={() => apply({ action: "start" })} />}
    <IconButton icon="route" label="Task details" onPress={() => setSheet("details")} />
    <IconButton icon="more" label="Task options" onPress={() => setSheet("options")} />
    <Sheet title="Task options" open={sheet === "options"} onClose={() => setSheet(undefined)} reducedMotion={reduced}>
      {open && <>
        <SheetItem label="Rename" disabled={busy} onPress={() => { setTitle(task.title); setSheet("rename"); }} />
        <SheetItem label="Archive" disabled={busy} onPress={() => run({ action: "archive" })} />
        {task.activeRunId && <SheetItem label="Stop" disabled={busy} onPress={() => run({ action: "stop" })} />}
        {task.state === "done" && <SheetItem label="Reopen" disabled={busy} onPress={() => run({ action: "reopen" })} />}
      </>}
      {task.archivedAt && <SheetItem label="Unarchive" disabled={busy} onPress={() => run({ action: "unarchive" })} />}
      {task.state === "saved" && <SheetItem label="Delete" destructive disabled={busy} onPress={() => run({ action: "delete" }, onDelete)} />}
    </Sheet>
    <Sheet title="Rename task" open={sheet === "rename"} onClose={() => setSheet(undefined)} reducedMotion={reduced}>
      <View className="gap-3 px-3 pb-3">
        <TextField label="Task title" value={title} onChangeText={setTitle} maxLength={TASK_TITLE_LIMIT} />
        <Button label="Save title" disabled={busy || !title.trim()} onPress={() => run({ action: "rename", title })} />
      </View>
    </Sheet>
    <Sheet title="Task details" open={sheet === "details"} onClose={() => setSheet(undefined)} reducedMotion={reduced}>
      {sheet === "details" && details}
    </Sheet>
  </>;
}

function LiveTaskDetails({ data }: { data: TaskDetail }) {
  const messages = useAuiState(({ thread }) => thread.messages);
  const plan = useMemo(() => latestTaskPlan(messages), [messages]);
  return <TaskDetails data={data} plan={plan} />;
}

function TaskDetails({ data: { task, updates, resources }, plan }: { data: TaskDetail; plan?: ReturnType<typeof latestTaskPlan> }) {
  return <View className="gap-4 px-3 pb-3">
    <View className="gap-1"><Text className="font-semibold text-foreground">Summary</Text>
      <Text className="text-foreground">{task.summary ?? task.brief}</Text></View>
    {plan ? <PlanCard plan={plan} /> : <View><Text className="font-semibold text-foreground">Plan</Text>
      <Text className="text-muted-foreground">No plan yet.</Text></View>}
    <View className="gap-1"><Text className="font-semibold text-foreground">Updates</Text>
      {updates.length ? updates.map((update) => <Text key={update.id} className="text-foreground">{update.text}</Text>)
        : <Text className="text-muted-foreground">No updates yet.</Text>}</View>
    <View className="gap-1"><Text className="font-semibold text-foreground">Files</Text>
      {resources.length ? <Attachments files={resources} /> : <Text className="text-muted-foreground">No files yet.</Text>}</View>
  </View>;
}

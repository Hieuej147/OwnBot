import { useAuiState } from "@assistant-ui/react-native";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useIsFocused, useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useMemo, useState } from "react";
import { Pressable, RefreshControl, ScrollView, Text, View } from "react-native";
import { groupTasks, latestTaskPlan, taskHasNewActivity, taskKeys, taskScopes, taskStatusLabels } from "@ownbot/client-core";
import { CreateTaskInputSchema, ThreadIdSchema, type Task, type TaskActionInput, type TaskScope } from "@ownbot/contracts";
import { foregroundRequest } from "../../lib/api/host";
import { listBots, mobileBotsKey } from "../../lib/inbox/inbox";
import { useSession } from "../../lib/session/session";
import { createTask, readTask, readTasks, updateTask } from "../../lib/tasks/api";
import { OpenChat } from "../chat/chat-screen";
import { PlanCard } from "../chat/plan-card";
import { IconButton, ScreenHeader } from "../inbox/screen-header";
import { Button } from "../shared/button";
import { SelectField, Sheet, SheetItem, TextField } from "../shared/form";
import { SafeArea } from "../shared/safe-area";

const statusColor: Record<Task["status"], string> = {
  needs_input: "text-waiting", working: "text-working", review: "text-done",
  done: "text-done", idle: "text-muted-foreground", cancelled: "text-muted-foreground",
};

function useTaskHost() {
  const { request, foreground } = useSession();
  const focused = useIsFocused();
  return { request, foreground, enabled: focused && !!foreground };
}

export function TasksScreen() {
  const router = useRouter();
  const client = useQueryClient();
  const { request, foreground, enabled } = useTaskHost();
  const [scope, setScope] = useState<TaskScope>("active");
  const [adding, setAdding] = useState(false);
  const [title, setTitle] = useState("");
  const [brief, setBrief] = useState("");
  const [botId, setBotId] = useState("");
  const list = useQuery({ queryKey: taskKeys.list(scope), enabled, refetchInterval: enabled ? 30_000 : false,
    queryFn: ({ signal }) => readTasks(foregroundRequest(request, foreground!), scope, signal) });
  const bots = useQuery({ queryKey: mobileBotsKey, enabled: enabled && adding,
    queryFn: ({ signal }) => listBots(foregroundRequest(request, foreground!), signal) });
  const create = useMutation({ mutationFn: (input: { botId: string; title: string; brief: string }) =>
    createTask(foregroundRequest(request, foreground!), input),
    onSuccess: (detail) => {
      client.setQueryData(taskKeys.detail(detail.task.id), detail);
      void client.invalidateQueries({ queryKey: taskKeys.all });
      setTitle(""); setBrief(""); setAdding(false);
      router.push({ pathname: "/tasks/[taskId]", params: { taskId: detail.task.id } });
    },
  });
  const selected = bots.data?.some(({ id }) => id === botId) ? botId : bots.data?.[0]?.id ?? "";
  const groups = groupTasks(list.data?.tasks ?? []);
  const schedules = new Map(list.data?.schedules.map((schedule) => [schedule.id, schedule]));

  return <SafeArea className="flex-1 bg-background">
    <ScreenHeader title="Tasks" back={() => { if (router.canGoBack()) router.back(); else router.replace("/"); }}>
      <IconButton icon="plus" label="Add a task" primary onPress={() => setAdding(true)} />
    </ScreenHeader>
    <ScrollView contentContainerClassName="gap-4 px-4 pb-8" refreshControl={<RefreshControl refreshing={list.isRefetching}
      onRefresh={() => { if (enabled) void list.refetch(); }} />}>
      <View accessibilityRole="tablist" className="flex-row flex-wrap gap-2">
        {taskScopes.map(({ value, label }) => <Pressable key={value} accessibilityRole="tab" accessibilityState={{ selected: scope === value }}
          onPress={() => setScope(value)} className={`min-h-11 justify-center rounded-full px-3 ${scope === value ? "bg-primary" : "border border-border bg-card"}`}>
          <Text className={scope === value ? "font-semibold text-primary-foreground" : "font-medium text-foreground"}>{label}</Text>
        </Pressable>)}
      </View>
      {list.isError && <Text accessibilityRole="alert" className="text-destructive">Could not load tasks. Pull to retry.</Text>}
      {list.isPending && enabled && <Text className="text-muted-foreground">Loading tasks…</Text>}
      {list.data && (scope === "active" || list.data.tasks.length ? groups.filter(({ status, tasks }) =>
        scope === "active" ? status !== "done" && status !== "cancelled" : tasks.length > 0,
      ).map(({ status, label, tasks }) => <View key={status} className="gap-2">
        <Text accessibilityRole="header" className={`font-semibold ${statusColor[status]}`}>{label} · {tasks.length}</Text>
        {tasks.map((task) => {
          const schedule = task.scheduleId && schedules.get(task.scheduleId);
          return <Pressable key={task.id} accessibilityRole="button" accessibilityLabel={`${task.title}${taskHasNewActivity(task) ? ", New activity" : ""}`}
            className="min-h-13 gap-1 rounded-xl border border-border bg-card px-4 py-3 active:bg-muted"
            onPress={() => router.push({ pathname: "/tasks/[taskId]", params: { taskId: task.id } })}>
            <View className="flex-row items-center gap-2">
              {taskHasNewActivity(task) && <View className="size-2 rounded-full bg-working" />}
              <Text className="shrink text-base font-semibold text-foreground">{task.title}</Text>
            </View>
            {schedule && <Text className="text-sm text-muted-foreground">{schedule.name}{schedule.enabled ? "" : " (paused)"}</Text>}
          </Pressable>;
        })}
      </View>) : <Text className="text-muted-foreground">No tasks in this view.</Text>)}
    </ScrollView>
    <Sheet title="Add a task" open={adding} onClose={() => setAdding(false)}>
      <View className="gap-3 px-3 pb-3">
        <TextField label="Title" maxLength={200} value={title} onChangeText={setTitle} />
        <TextField label="Brief" maxLength={20_000} lines={4} value={brief} onChangeText={setBrief} />
        <SelectField label="Bot" value={selected} options={bots.data?.map(({ id, name }) => ({ value: id, label: name })) ?? []} onChange={setBotId} />
        {(create.isError || bots.isError) && <Text accessibilityRole="alert" className="text-destructive">{bots.isError ? "Could not load bots." : "Could not add the task."}</Text>}
        <Button label="Add task" disabled={!enabled || create.isPending || !selected || !title.trim() || !brief.trim()} onPress={() => {
          const input = CreateTaskInputSchema.safeParse({ botId: selected, title, brief });
          if (input.success) create.mutate(input.data);
        }} />
      </View>
    </Sheet>
  </SafeArea>;
}

export function TaskScreen() {
  const { taskId } = useLocalSearchParams<{ taskId: string }>();
  const id = ThreadIdSchema.safeParse(taskId).data;
  const { request, foreground, enabled } = useTaskHost();
  const router = useRouter();
  const detail = useQuery({ queryKey: taskKeys.detail(id ?? ""), enabled: enabled && !!id, retry: false,
    queryFn: ({ signal }) => readTask(foregroundRequest(request, foreground!), id!, signal), refetchInterval: enabled ? 30_000 : false });
  const task = detail.data?.task;
  const activityAt = task?.lastActivityAt;
  const unseen = task && taskHasNewActivity(task);
  useEffect(() => {
    if (id && activityAt && unseen && enabled && foreground) {
      void updateTask(foregroundRequest(request, foreground), id, { action: "seen", through: activityAt }).catch(() => undefined);
    }
  }, [activityAt, enabled, foreground, id, request, unseen]);

  if (!task || !detail.data) return <SafeArea className="flex-1 bg-background">
    <ScreenHeader title="Task" back={() => { if (router.canGoBack()) router.back(); else router.replace("/tasks"); }} />
    <Text className="px-4 text-muted-foreground">{!id || detail.isError ? "Could not open this task." : "Opening task…"}</Text>
    {id && detail.isError && <Button label="Retry" onPress={() => { if (enabled) void detail.refetch(); }} />}
  </SafeArea>;
  return <OpenChat key={task.threadId} id={task.threadId} task={task}
    taskPanel={<TaskPanel task={task} updates={detail.data.updates} />} />;
}

function TaskPanel({ task, updates }: { task: Task; updates: NonNullable<Awaited<ReturnType<typeof readTask>>>["updates"] }) {
  const client = useQueryClient();
  const { request, foreground, enabled } = useTaskHost();
  const [open, setOpen] = useState(false);
  const [changes, setChanges] = useState("");
  const [requesting, setRequesting] = useState(false);
  const messages = useAuiState(({ thread }) => thread.messages);
  const plan = useMemo(() => latestTaskPlan(messages), [messages]);
  const action = useMutation({
    mutationFn: (input: TaskActionInput) => updateTask(foregroundRequest(request, foreground!), task.id, input),
    onSuccess: () => { setChanges(""); setRequesting(false); },
    onSettled: () => { void client.invalidateQueries({ queryKey: taskKeys.all }); },
  });
  const disabled = !enabled || action.isPending;
  const ended = task.state === "done" || task.state === "cancelled";
  return <>
    <IconButton icon="route" label="Task plan and details" onPress={() => setOpen(true)} />
    <Sheet title="Task details" open={open} onClose={() => setOpen(false)}>
      <View className="gap-3 px-3 pb-3">
        <Text className={`font-semibold ${statusColor[task.status]}`}>{taskStatusLabels[task.status]}</Text>
        <View className="gap-1 rounded-xl border border-border bg-card p-3">
          <Text className="font-semibold text-foreground">Summary</Text>
          <Text className="text-foreground">{task.summary ?? task.brief}</Text>
        </View>
        {plan && <PlanCard plan={plan} />}
        {updates.length > 0 && <View className="gap-2 rounded-xl border border-border bg-card p-3">
          <Text className="font-semibold text-foreground">Updates</Text>
          {updates.map((update) => <Text key={update.id} className="text-foreground">{update.text}</Text>)}
        </View>}
        {!task.archivedAt && task.state === "review" && <>
          <SheetItem label="Mark as done" disabled={disabled} onPress={() => action.mutate({ action: "done" })} />
          <SheetItem label="Request changes" disabled={disabled} onPress={() => setRequesting(!requesting)} />
          {requesting && <>
            <TextField label="Changes to make" value={changes} onChangeText={setChanges} lines={3} maxLength={20_000} />
            <Button label="Send changes" disabled={disabled || !changes.trim()} onPress={() => action.mutate({ action: "request_changes", text: changes })} />
          </>}
        </>}
        {!task.archivedAt && !ended && <SheetItem label="Cancel task" destructive disabled={disabled} onPress={() => action.mutate({ action: "cancel" })} />}
        {!task.archivedAt && <SheetItem label="Archive" disabled={disabled} onPress={() => action.mutate({ action: "archive" })} />}
        {(task.archivedAt || ended) && <SheetItem label="Reopen" disabled={disabled} onPress={() => action.mutate({ action: "reopen" })} />}
        {action.isError && <Text accessibilityRole="alert" className="text-destructive">Could not update the task.</Text>}
      </View>
    </Sheet>
  </>;
}

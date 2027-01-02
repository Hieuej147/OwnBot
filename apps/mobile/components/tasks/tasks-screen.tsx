import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "expo-router";
import { getItemAsync, setItemAsync } from "expo-secure-store";
import { useEffect, useRef, useState } from "react";
import { LayoutAnimation, Pressable, RefreshControl, ScrollView, View } from "react-native";
import { Text, TextInput } from "../shared/text";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { canRunTasks, filterTasks, groupTasks, taskKeys, taskSorts, taskTabs, type TaskSort } from "@ownbot/client-core";
import type { CreateTaskInput, Task, TaskActionInput, TaskScope } from "@ownbot/contracts";
import { foregroundRequest } from "../../lib/api/host";
import { useReducedMotion } from "../../lib/avatar/use-reduced-motion";
import { listBots, mobileBotsKey } from "../../lib/inbox/inbox";
import { createTask } from "../../lib/tasks/api";
import { IconButton, ScreenHeader } from "../inbox/screen-header";
import { Button } from "../shared/button";
import { Sheet, SheetItem } from "../shared/form";
import { Icon } from "../shared/icon";
import { SafeArea } from "../shared/safe-area";
import { TaskComposer, TaskRow } from "./task-components";
import { useTaskAction, useTaskHost, useTasks } from "./task-queries";

export function TasksScreen() {
  const router = useRouter();
  const { bottom } = useSafeAreaInsets();
  const client = useQueryClient();
  const { request, foreground, enabled, userId } = useTaskHost();
  const reduced = useReducedMotion();
  const [scope, setScope] = useState<Exclude<TaskScope, "resolved">>("active");
  const [resolvedOpen, setResolvedOpen] = useState(false);
  const [composing, setComposing] = useState(false);
  const [menu, setMenu] = useState(false);
  const [sortOpen, setSortOpen] = useState(false);
  const [sort, setSort] = useState<TaskSort>("recent");
  const [search, setSearch] = useState("");
  const [undo, setUndo] = useState<Task>();
  const [lastBot, setLastBot] = useState<string | null>(null);
  const [checking, setChecking] = useState<ReadonlyMap<string, Task>>(new Map());
  const checkingRef = useRef(new Set<string>());
  const preference = "ownbot.last-task-bot." + userId;
  useEffect(() => {
    let current = true;
    void getItemAsync(preference).then((botId) => { if (current) setLastBot(botId); }).catch(() => undefined);
    return () => { current = false; };
  }, [preference]);
  const list = useTasks(scope);
  const resolved = useTasks("resolved", scope === "active" && resolvedOpen);
  const bots = useQuery({ queryKey: mobileBotsKey, enabled, staleTime: Infinity,
    queryFn: ({ signal }) => listBots(foregroundRequest(request, foreground!), signal) });
  const action = useTaskAction();
  const create = useMutation({ mutationFn: (input: CreateTaskInput) => createTask(foregroundRequest(request, foreground!), input),
    onSuccess: (detail) => {
      client.setQueryData(taskKeys.detail(detail.task.id), detail);
      void client.invalidateQueries({ queryKey: taskKeys.all });
    },
  });
  function openTask(task: Task) { router.push({ pathname: "/tasks/[taskId]", params: { taskId: task.id } }); }

  async function check(task: Task) {
    if (checkingRef.current.has(task.id)) return;
    checkingRef.current.add(task.id);
    setChecking((rows) => new Map(rows).set(task.id, task));
    try {
      await Promise.all([
        action.mutateAsync({ id: task.id, input: { action: "done" } }),
        reduced ? undefined : new Promise<void>((resolve) => setTimeout(resolve, 220)),
      ]);
      setUndo(task);
    } catch {
      // The mutation displays the error above the list.
    } finally {
      if (!reduced) LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
      checkingRef.current.delete(task.id);
      setChecking((rows) => {
        const next = new Map(rows);
        next.delete(task.id);
        return next;
      });
    }
  }

  const items = new Map((list.data?.tasks ?? []).map((task) => [task.id, task]));
  if (scope === "active") for (const [id, task] of checking) items.set(id, task);
  const visible = filterTasks([...items.values()], search, sort);
  const visibleResolved = filterTasks((resolved.data?.tasks ?? []).filter(({ id }) => !checking.has(id)), search, sort);
  const rows = (tasks: readonly Task[]) => tasks.map((task) => <TaskRow key={task.id} task={task} bots={bots.data ?? []}
    busy={!enabled || (action.isPending && action.variables?.id === task.id)} checking={checking.has(task.id)} reduced={reduced}
    onOpen={() => openTask(task)} onCheck={() => void check(task)} onAction={(input: TaskActionInput) => action.mutate({ id: task.id, input })} />);

  return <SafeArea className="flex-1 bg-background">
    <ScreenHeader title={scope === "archived" ? "Archived tasks" : "Tasks"} back={() => { if (router.canGoBack()) router.back(); else router.replace("/"); }}>
      <IconButton icon="more" label="Task list options" onPress={() => setMenu(true)} />
    </ScreenHeader>
    <View className="gap-2 border-b border-border px-4 pb-2">
      <View className="flex-row items-center gap-2">
        {taskTabs.map(({ value, label }) => <Button key={value} label={label} secondary={scope !== value} onPress={() => setScope(value)} />)}
        <View className="flex-1" />
        <IconButton icon="up" label="Sort tasks" onPress={() => setSortOpen(true)} />
      </View>
      <TextInput accessibilityLabel="Search tasks" placeholder="Search by title" placeholderTextColorClassName="accent-muted-foreground"
        className="min-h-11 rounded-xl border border-border bg-card px-3 text-foreground" value={search} onChangeText={setSearch} />
    </View>
    {action.isError && <Text accessibilityRole="alert" className="px-4 pt-2 text-destructive">Could not update the task.</Text>}
    <ScrollView contentContainerClassName="gap-4 px-4 pt-4 pb-24" keyboardShouldPersistTaps="handled"
      refreshControl={<RefreshControl refreshing={list.isRefetching} onRefresh={() => { void list.refetch(); if (resolvedOpen) void resolved.refetch(); }} />}>
      {list.isPending && <Text className="text-muted-foreground">Loading tasks…</Text>}
      {list.isError && <Text accessibilityRole="alert" className="text-destructive">Could not load tasks. Pull to retry.</Text>}
      {list.data && !visible.length && <Text className="px-1 text-muted-foreground">
        {search.trim() ? "No tasks match your search." : scope === "active" ? "Start a task with + or pick one from Up next."
          : scope === "up_next" ? "Save a task for later to see it here." : "Archive a task to set it aside."}
      </Text>}
      {scope === "active" ? groupTasks(visible).map((group) => <View key={group.status}>
        <Text accessibilityRole="header" className="px-1 font-medium text-muted-foreground">{group.label + "  " + group.tasks.length}</Text>
        {rows(group.tasks)}
      </View>) : rows(visible)}
      {scope === "active" && <View className="border-t border-border pt-2">
        <Pressable accessibilityRole="button" accessibilityState={{ expanded: resolvedOpen }}
          onPress={() => setResolvedOpen(!resolvedOpen)} className="min-h-11 flex-row items-center justify-between px-2">
          <Text className="font-semibold text-foreground">Resolved</Text><Icon name={resolvedOpen ? "up" : "down"} className="text-muted-foreground" />
        </Pressable>
        {resolvedOpen && (resolved.isError ? <Text className="px-2 text-destructive">Could not load resolved tasks.</Text>
          : resolved.isPending ? <Text className="px-2 text-muted-foreground">Loading resolved tasks…</Text>
          : visibleResolved.length ? rows(visibleResolved) : <Text className="px-2 text-muted-foreground">
            {search.trim() ? "No resolved tasks match your search." : "Tasks you mark as done will appear here."}
          </Text>)}
      </View>}
    </ScrollView>
    {undo && <View className="absolute right-20 left-4 flex-row items-center gap-2 rounded-2xl border border-border bg-card p-2"
      style={{ bottom: bottom + 16 }}>
      <Text className="flex-1 text-foreground">Task marked as done</Text>
      <Button label="Undo" secondary disabled={!enabled} onPress={() => { action.mutate({ id: undo.id, input: { action: "reopen" } }); setUndo(undefined); }} />
      <Pressable accessibilityRole="button" accessibilityLabel="Dismiss" onPress={() => setUndo(undefined)} className="p-2"><Icon name="close" className="text-muted-foreground" /></Pressable>
    </View>}
    <View className="absolute right-4" style={{ bottom: bottom + 16 }}>
      <IconButton icon="plus" label="New task" primary testID="new-task" onPress={() => setComposing(true)} />
    </View>
    <Sheet title="Task list options" open={menu} onClose={() => setMenu(false)} reducedMotion={reduced}>
      <SheetItem label={scope === "archived" ? "Back to active" : "Archived"} onPress={() => { setScope(scope === "archived" ? "active" : "archived"); setMenu(false); }} />
    </Sheet>
    <Sheet title="Sort tasks" open={sortOpen} onClose={() => setSortOpen(false)} reducedMotion={reduced}>
      {taskSorts.map(({ value, label }) => <SheetItem key={value} label={label} selected={value === sort}
        onPress={() => { setSort(value); setSortOpen(false); }} />)}
    </Sheet>
    <TaskComposer open={composing} bots={(bots.data ?? []).filter(canRunTasks)} lastBot={lastBot} enabled={enabled} reduced={reduced} onClose={() => setComposing(false)}
      onCreate={async (input) => {
        const { task } = await create.mutateAsync(input);
        setLastBot(input.botId);
        void setItemAsync(preference, input.botId).catch(() => undefined);
        if (input.start) openTask(task);
        else setScope("up_next");
      }} />
  </SafeArea>;
}

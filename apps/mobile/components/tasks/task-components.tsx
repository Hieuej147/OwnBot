import { useEffect, useState } from "react";
import { Animated, Pressable, Text, TextInput, View } from "react-native";
import { taskContinuation, taskHasNewActivity, taskStatusLabels } from "@ownbot/client-core";
import { CreateTaskInputSchema, TASK_TEXT_LIMIT, type CreateTaskInput, type Task, type TaskActionInput } from "@ownbot/contracts";
import type { Inbox } from "../../lib/inbox/inbox";
import { IconButton } from "../inbox/screen-header";
import { BotAvatar } from "../shared/bot-avatar";
import { Button } from "../shared/button";
import { Sheet, SheetItem } from "../shared/form";
import { Icon } from "../shared/icon";

const statusColor: Record<Task["status"], string> = {
  needs_input: "text-waiting", working: "text-working", ready_for_review: "text-done",
  resolved: "text-done", saved: "text-muted-foreground", failed: "text-destructive", stopped: "text-muted-foreground",
};

export function TaskStatus({ status, next, waiting, reduced = true }: { status: Task["status"]; next?: string | null; waiting?: string | undefined; reduced?: boolean }) {
  const [opacity] = useState(() => new Animated.Value(1));
  useEffect(() => {
    if (reduced || waiting) return;
    opacity.setValue(status === "working" ? 1 : 0.65);
    const animation = status === "working" ? Animated.loop(Animated.sequence([
      Animated.timing(opacity, { toValue: 0.63, duration: 1000, useNativeDriver: true, isInteraction: false }),
      Animated.timing(opacity, { toValue: 1, duration: 1000, useNativeDriver: true, isInteraction: false }),
    ])) : Animated.timing(opacity, { toValue: 1, duration: 160, useNativeDriver: true, isInteraction: false });
    animation.start();
    return () => { animation.stop(); opacity.setValue(1); };
  }, [opacity, reduced, status, waiting]);
  if (waiting) return <View>
    {status === "needs_input" && <Text className="text-sm font-medium text-waiting">{taskStatusLabels[status]}</Text>}
    <Text className="text-sm font-medium text-waiting">{waiting}</Text>
    {next && <Text className="text-sm text-muted-foreground">{next}</Text>}
  </View>;
  return <Animated.View style={{ opacity }}><Text numberOfLines={1} className="text-sm text-muted-foreground">
    <Text className={"font-medium " + statusColor[status]}>{taskStatusLabels[status]}</Text>{next && " · " + next}
  </Text></Animated.View>;
}

export function TaskRow({ task, bots, checking, reduced, busy, onOpen, onCheck, onAction }: {
  task: Task;
  bots: Inbox["bots"];
  checking: boolean;
  reduced: boolean;
  busy: boolean;
  onOpen: () => void;
  onCheck: () => void;
  onAction: (input: TaskActionInput) => void;
}) {
  const [options, setOptions] = useState(false);
  const bot = bots.find(({ id }) => id === task.botId);
  const suggester = bots.find(({ id }) => id === task.suggestedByBotId);
  const context = [task.routineName, task.state === "saved" && task.source !== "person"
    ? "Suggested by " + (suggester?.name ?? "a bot") : null].filter(Boolean).join(" · ");
  const unread = taskHasNewActivity(task);
  const continuation = taskContinuation(task);
  const waiting = !checking && task.state === "open" ? continuation.waiting : undefined;
  const note = waiting ? continuation.note : task.next;
  const status = checking ? "resolved" : task.status;
  return <View className="rounded-xl px-1">
    <View className="min-h-16 flex-row items-center gap-1">
      {task.state === "open" && !task.archivedAt && <Pressable accessibilityRole="checkbox" accessibilityLabel={"Mark " + task.title + " as done"}
        accessibilityState={{ checked: checking, disabled: busy }} disabled={busy || checking} onPress={onCheck} className="size-11 items-center justify-center">
        <Icon name={checking ? "circleCheck" : "circle"} className={checking ? "text-done" : "text-muted-foreground"} />
      </Pressable>}
      <Pressable accessibilityRole="link" accessibilityLabel={task.title}
        accessibilityHint={[(!waiting || status === "needs_input") && taskStatusLabels[status], waiting, !checking && note, context].filter(Boolean).join(". ")}
        onPress={onOpen} className="min-w-0 flex-1 gap-0.5 rounded-xl px-1 py-2 active:bg-muted">
        <Text numberOfLines={1} className="font-semibold text-foreground">{task.title}</Text>
        <TaskStatus status={status} waiting={waiting} next={checking ? null : note} reduced={reduced} />
        {context && <Text numberOfLines={1} className="text-xs text-muted-foreground">{context}</Text>}
      </Pressable>
      {bot && <View accessible accessibilityLabel={bot.name}><BotAvatar bot={bot} size={34} /></View>}
      <View accessibilityLabel={unread ? "Unread activity" : undefined}
        className={"mr-1 size-1.5 rounded-full " + (unread ? "bg-working" : "")} />
      {task.state === "saved" && !task.archivedAt && <>
        <Pressable accessibilityRole="button" disabled={busy} onPress={() => onAction({ action: "start" })}
          className="min-h-11 justify-center rounded-full border border-border px-3 active:bg-muted">
          <Text className="font-semibold text-foreground">Start</Text>
        </Pressable>
        <IconButton icon="more" label={"Options for " + task.title} onPress={() => setOptions(true)} />
        <Sheet title="Task options" open={options} onClose={() => setOptions(false)} reducedMotion={reduced}>
          <SheetItem label="Delete" destructive disabled={busy} onPress={() => { setOptions(false); onAction({ action: "delete" }); }} />
        </Sheet>
      </>}
    </View>
    {waiting && <View className="flex-row flex-wrap gap-2 pb-2">
      <Button label="Continue now" testID="task-row-continue" secondary disabled={busy} onPress={() => onAction({ action: "continue" })} />
      <Button label="Stop" testID="task-row-stop" secondary disabled={busy} onPress={() => onAction({ action: "stop" })} />
    </View>}
  </View>;
}

export function TaskComposer({ open, bots, lastBot, enabled, reduced, onClose, onCreate }: {
  open: boolean;
  bots: Inbox["bots"];
  lastBot: string | null;
  enabled: boolean;
  reduced: boolean;
  onClose: () => void;
  onCreate: (input: CreateTaskInput) => Promise<void>;
}) {
  const [text, setText] = useState("");
  const [botId, setBotId] = useState<string>();
  const [choosing, setChoosing] = useState(false);
  const [sendOptions, setSendOptions] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  const bot = bots.find(({ id }) => id === (botId ?? lastBot)) ?? bots[0];
  const disabled = !enabled || !bot || !text.trim() || pending;

  async function submit(start: boolean) {
    const input = CreateTaskInputSchema.safeParse({ text, botId: bot?.id, start });
    if (!input.success || disabled) return;
    setPending(true);
    setError(false);
    setSendOptions(false);
    try {
      await onCreate(input.data);
      setText("");
      setBotId(undefined);
      onClose();
    } catch {
      setError(true);
    } finally {
      setPending(false);
    }
  }

  return <Sheet title="New task" open={open} reducedMotion={reduced} onClose={() => {
    if (!pending) { setChoosing(false); setSendOptions(false); onClose(); }
  }}>
    <View className="gap-3 px-3 pb-3">
      <TextInput multiline accessibilityLabel="What should the bot do?" testID="task-input" placeholder="What should the bot do?"
        placeholderTextColorClassName="accent-muted-foreground" maxLength={TASK_TEXT_LIMIT}
        className="min-h-24 max-h-56 rounded-xl border border-border bg-background p-3 text-base text-foreground"
        value={text} onChangeText={setText} textAlignVertical="top" />
      <Pressable accessibilityRole="button" accessibilityLabel={"Bot: " + (bot?.name ?? "Choose a bot")}
        accessibilityState={{ expanded: choosing }} onPress={() => setChoosing(!choosing)}
        className="min-h-12 flex-row items-center gap-2 rounded-xl border border-border px-3">
        {bot && <BotAvatar bot={bot} size={32} />}
        <Text className="flex-1 text-foreground">{bot?.name ?? "Choose a bot"}</Text><Icon name="down" className="text-muted-foreground" />
      </Pressable>
      {choosing && bots.map((candidate) => <Pressable key={candidate.id} accessibilityRole="button"
        accessibilityState={{ selected: candidate.id === bot?.id }} onPress={() => { setBotId(candidate.id); setChoosing(false); }}
        className="min-h-11 flex-row items-center gap-2 rounded-xl px-3 active:bg-muted">
        <BotAvatar bot={candidate} size={30} /><Text className="text-foreground">{candidate.name}</Text>
      </Pressable>)}
      {!bot && <Text className="text-muted-foreground">Add a bot before creating a task.</Text>}
      {error && <Text accessibilityRole="alert" className="text-destructive">Could not create the task. Try again.</Text>}
      {sendOptions && <View className="self-end rounded-xl border border-border bg-card">
        <SheetItem label="Save for later" disabled={disabled} onPress={() => void submit(false)} />
      </View>}
      <View className="flex-row items-center justify-end gap-2">
        <Pressable accessibilityRole="button" accessibilityLabel="Send options" accessibilityState={{ expanded: sendOptions, disabled }}
          disabled={disabled} onPress={() => setSendOptions(!sendOptions)} className="size-12 items-center justify-center rounded-full active:bg-muted disabled:opacity-50">
          <Icon name="more" className="text-foreground" />
        </Pressable>
        <Button label="Send" disabled={disabled} onPress={() => void submit(true)} />
      </View>
    </View>
  </Sheet>;
}

export function TaskFailedNotice({ reason, busy, retry }: { reason: string | null; busy: boolean; retry: () => void }) {
  return <View accessibilityLiveRegion="polite" className="mx-4 mb-2 flex-row items-center gap-2 rounded-xl border border-destructive/25 bg-card p-2">
    <View className="flex-1 gap-0.5"><Text className="font-semibold text-destructive">The task run failed</Text>
      <Text className="text-foreground">{reason ?? "Something went wrong during the run."}</Text></View>
    <Button label="Try again" secondary disabled={busy} onPress={retry} />
  </View>;
}

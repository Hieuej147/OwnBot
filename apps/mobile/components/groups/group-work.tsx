import { groupReplyMotion, liveDraftTargets, pausedGroups, RUN_DONE_MS, taskStatusText, workingBots, workingSentence, type PickedMention } from "@ownbot/client-core";
import { CHANNEL_ASSIGNMENT_LIMIT, plainMentionText, type ChannelTask } from "@ownbot/contracts";
import { useMemo, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { useReducedMotion } from "../../lib/avatar/use-reduced-motion";
import { useGroupLiveReplies } from "../../lib/groups/live-draft";
import { BotAvatar } from "../shared/bot-avatar";
import { Button } from "../shared/button";
import { Sheet, SheetItem } from "../shared/form";
import { Icon } from "../shared/icon";
import { GroupLiveReplies, type GroupBot } from "./group-live-replies";

/** Above the message box: who works, what waits for the person, and work that stopped. */
export function GroupWork({ open, stopped, members, bots, busy, nameOf, openChat, onResume, onDrop }: {
  open: readonly ChannelTask[]; stopped: readonly ChannelTask[]; members: readonly PickedMention[]; bots: readonly GroupBot[];
  busy: boolean; nameOf: (botId: string) => string;
  openChat: (threadId: string) => void; onResume: (taskId: string, botId: string | null) => void; onDrop: (taskId: string) => void;
}) {
  const [reassigning, setReassigning] = useState<ChannelTask>();
  const targets = useMemo(() => liveDraftTargets(open), [open]);
  const replies = useGroupLiveReplies(targets);
  const reduced = useReducedMotion();
  const botsById = useMemo(() => new Map(bots.map((bot) => [bot.id, bot])), [bots]);
  const working = workingBots(open);
  const waiting = open.filter((task) => task.waitingForPerson && task.executionThreadId);
  const paused = pausedGroups(stopped);
  const cards = [
    ...paused.map(({ top, botIds }) => ({ task: top, asked: [top.recipientBotId], title: "Paused", detail: `This request reached ${CHANNEL_ASSIGNMENT_LIMIT} assignments: ${botIds.map(nameOf).join(", ")}` })),
    // One message asks each bot once, so a bot that it already asked is not offered.
    ...stopped.filter(({ status }) => status !== "paused").map((task) => ({ task, title: nameOf(task.recipientBotId), detail: taskStatusText(task),
      asked: [task.recipientBotId, ...task.request.tasks.map(({ recipientBotId }) => recipientBotId)] })),
  ];
  const others = (asked: readonly string[]) => members.filter(({ botId }) => !asked.includes(botId));
  const reassign = cards.find(({ task }) => task.id === reassigning?.id);
  if (!working.length && !waiting.length && !cards.length && !replies.some(({ draft }) => draft.visible)) return null;

  return <View className="max-h-[45vh] shrink-0">
    <ScrollView keyboardShouldPersistTaps="handled" className="grow-0" contentContainerClassName="gap-2 px-4 py-2">
      <GroupLiveReplies replies={replies} botsById={botsById} nameOf={nameOf} reduced={reduced} />
      {working.length > 0 && <View className="flex-row items-center gap-2">
        <View className="flex-row pr-2">
          {working.map((botId) => {
            const bot = botsById.get(botId);
            const motion = groupReplyMotion(replies, botId);
            return bot && <View key={botId} className="-mr-2 rounded-full bg-background">
              <BotAvatar bot={bot} size={32} motion={reduced ? undefined : motion} duration={motion === "done" ? RUN_DONE_MS : undefined} />
            </View>;
          })}
        </View>
        <Text testID="group-working" accessibilityLiveRegion="polite" className="min-w-0 shrink text-muted-foreground">{workingSentence(working.map(nameOf))}…</Text>
      </View>}
      {waiting.map((task) => <Pressable key={task.id} accessibilityRole="button" accessibilityHint="Opens the bot's work" testID={`group-waiting-${task.id}`}
        onPress={() => openChat(task.executionThreadId!)} className="min-h-14 flex-row items-center gap-3 rounded-2xl border border-border bg-card px-4 active:bg-muted">
        <Icon name="lock" size={18} className="text-waiting" />
        <Text className="flex-1 font-medium text-foreground">{nameOf(task.recipientBotId)} needs your answer</Text>
        <Icon name="right" size={18} className="text-muted-foreground" />
      </Pressable>)}
      {cards.map(({ task, asked, title, detail }) => <View key={task.id} className="gap-2 rounded-2xl border border-border bg-card p-4">
        <Text numberOfLines={2} className="text-foreground"><Text className="font-semibold">{title}</Text> {plainMentionText(task.request.text)}</Text>
        <Text className="text-sm text-muted-foreground">{detail}</Text>
        <View className="flex-row flex-wrap gap-2">
          {members.some(({ botId }) => botId === task.recipientBotId) && <Button label="Continue" disabled={busy} onPress={() => onResume(task.id, null)} />}
          {others(asked).length > 0 && <Button label="Reassign" secondary disabled={busy} onPress={() => setReassigning(task)} />}
          <Button label="Drop" secondary disabled={busy} onPress={() => onDrop(task.id)} />
        </View>
      </View>)}
    </ScrollView>
    <Sheet title="Give this work to" open={!!reassign} onClose={() => setReassigning(undefined)}>
      {reassign && others(reassign.asked).map(({ botId, name }) => <SheetItem key={botId} label={name}
        onPress={() => { setReassigning(undefined); onResume(reassign.task.id, botId); }} />)}
    </Sheet>
  </View>;
}

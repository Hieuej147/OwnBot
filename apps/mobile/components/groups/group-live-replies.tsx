import { groupReplyStatus, type GroupLiveReply } from "@ownbot/client-core";
import type { BotRecord } from "@ownbot/contracts";
import { View } from "react-native";
import { Text } from "../shared/text";
import { PlanCard } from "../chat/plan-card";
import { RunElapsed } from "../chat/run-status-line";
import { BotMarkdown } from "../content/markdown";
import { TextActions } from "../content/select-text";
import { BotAvatar } from "../shared/bot-avatar";

export type GroupBot = Pick<BotRecord, "id" | "name" | "avatar" | "color">;

/** One member's live reply, including the brief Done status before it is removed. */
export function LiveReply({ reply, bot, name }: { reply: GroupLiveReply; bot: GroupBot | undefined; name: string }) {
  const { target, draft, startedAt } = reply;
  const status = groupReplyStatus(reply);
  if (!draft.visible || !status) return null;
  return <View testID={`group-live-${target.id}`} accessibilityState={{ busy: !draft.finished }} className="flex-row gap-2">
    {bot && <BotAvatar bot={bot} size={32} motion={status.motion} />}
    <View className="min-w-0 flex-1 gap-1.5">
      <View className="flex-row flex-wrap items-baseline gap-x-2">
        <Text className="text-sm font-semibold text-foreground">{name}</Text>
        <Text testID="group-live-step" className="text-sm text-working">{status.label}</Text>
        {!draft.finished && <RunElapsed startedAt={startedAt} withLabel />}
      </View>
      {!draft.finished && draft.plan ? <PlanCard plan={draft.plan} /> : null}
      {!draft.finished && draft.text ? <TextActions text={draft.text}><BotMarkdown text={draft.text} streaming /></TextActions> : null}
    </View>
  </View>;
}

/** The replies members are writing now, streamed from their runs. */
export function GroupLiveReplies({ replies, botsById, nameOf }: {
  replies: readonly GroupLiveReply[]; botsById: ReadonlyMap<string, GroupBot>; nameOf: (botId: string) => string;
}) {
  const visible = replies.filter(({ draft }) => draft.visible);
  if (!visible.length) return null;
  return <View accessibilityLabel="Replies being written" className="gap-4">
    {visible.map((reply) => <LiveReply key={reply.target.runId} reply={reply} bot={botsById.get(reply.target.recipientBotId)}
      name={nameOf(reply.target.recipientBotId)} />)}
  </View>;
}

import { groupReplyStatus, RUN_DONE_MS, type GroupLiveReply } from "@ownbot/client-core";
import type { BotRecord } from "@ownbot/contracts";
import { Text, View } from "react-native";
import { PlanCard } from "../chat/plan-card";
import { RunElapsed } from "../chat/run-status-line";
import { BotMarkdown } from "../content/markdown";
import { copyText } from "../content/primitives";
import { BotAvatar } from "../shared/bot-avatar";

export type GroupBot = Pick<BotRecord, "id" | "name" | "avatar" | "color">;

/** One member's live reply, including the brief Done status before it is removed. */
export function LiveReply({ reply, bot, name, reduced }: { reply: GroupLiveReply; bot: GroupBot | undefined; name: string; reduced: boolean }) {
  const { target, draft, startedAt } = reply;
  const status = groupReplyStatus(reply);
  if (!draft.visible || !status) return null;
  return <View testID={`group-live-${target.id}`} accessibilityState={{ busy: !draft.finished }} className="flex-row gap-2">
    {bot && <BotAvatar bot={bot} size={32} motion={reduced ? undefined : status.motion} duration={draft.finished ? RUN_DONE_MS : undefined} />}
    <View className="min-w-0 flex-1 gap-1.5">
      <View className="flex-row flex-wrap items-baseline gap-x-2">
        <Text className="text-sm font-semibold text-foreground">{name}</Text>
        <Text testID="group-live-step" className="text-sm text-working">{status.label}</Text>
        {!draft.finished && <RunElapsed startedAt={startedAt} withLabel />}
      </View>
      {!draft.finished && draft.plan ? <PlanCard plan={draft.plan} /> : null}
      {!draft.finished && draft.text ? <BotMarkdown text={draft.text} copyMessage={() => copyText(draft.text)} streaming /> : null}
    </View>
  </View>;
}

/** The replies members are writing now, streamed from their runs. */
export function GroupLiveReplies({ replies, botsById, nameOf, reduced }: {
  replies: readonly GroupLiveReply[]; botsById: ReadonlyMap<string, GroupBot>; nameOf: (botId: string) => string; reduced: boolean;
}) {
  const visible = replies.filter(({ draft }) => draft.visible);
  if (!visible.length) return null;
  return <View accessibilityLabel="Replies being written" className="gap-4">
    {visible.map((reply) => <LiveReply key={reply.target.runId} reply={reply} bot={botsById.get(reply.target.recipientBotId)}
      name={nameOf(reply.target.recipientBotId)} reduced={reduced} />)}
  </View>;
}

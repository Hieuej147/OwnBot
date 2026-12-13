import type { ChannelRecord } from "@ownbot/contracts";
import { View } from "react-native";
import type { Inbox } from "../../lib/inbox/inbox";
import { BotAvatar } from "../shared/bot-avatar";
import { Icon } from "../shared/icon";

/** The first two members, or a people icon for an empty group. */
export function GroupAvatar({ group, bots, size }: { group: ChannelRecord; bots: Inbox["bots"]; size: number }) {
  const shown = group.members.slice(0, 2);
  const bot = (index: number) => bots.find(({ id }) => id === shown[index]!.botId) ?? { name: shown[index]!.name, avatar: null };
  if (shown.length === 1) return <BotAvatar bot={bot(0)} size={size} />;
  return <View accessible={false} style={{ width: size, height: size }} className={shown.length ? "" : "items-center justify-center rounded-full bg-muted"}>
    {shown.length ? <>
      <View className="absolute left-0 top-0"><BotAvatar bot={bot(0)} size={size * 0.68} /></View>
      <View className="absolute right-0 bottom-0 rounded-full bg-background p-0.5"><BotAvatar bot={bot(1)} size={size * 0.62} /></View>
    </> : <Icon name="users" className="text-muted-foreground" />}
  </View>;
}

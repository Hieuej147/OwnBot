import { useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { Text } from "../shared/text";
import { openInbox, type Inbox } from "../../lib/inbox/inbox";
import { useSession } from "../../lib/session/session";
import { BotAvatar } from "../shared/bot-avatar";
import { botRowMotion } from "../../lib/avatar/bot-motion";

/** Pinned bots. A tap opens the bot's main chat. */
export function PinnedBots({ bots, openChat }: { bots: Inbox["bots"]; openChat: (threadId: string) => void }) {
  const client = useQueryClient();
  const { request, foreground } = useSession();
  const opening = useRef(false);
  const [failed, setFailed] = useState(false);
  const pinned = bots.filter((bot) => bot.pinned);
  if (!pinned.length) return null;

  async function open(botId: string) {
    if (opening.current || !foreground) return;
    opening.current = true;
    setFailed(false);
    try {
      const thread = await openInbox(request, botId, foreground);
      if (foreground.aborted) return;
      client.setQueryData(["mobile", "chat", thread.id], thread);
      openChat(thread.id);
    } catch { if (!foreground.aborted) setFailed(true); }
    finally { opening.current = false; }
  }

  return <View className="gap-1 pb-2">
    <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerClassName="gap-1">
      {pinned.map((bot) => <Pressable key={bot.id} accessibilityRole="button"
        accessibilityLabel={`Open ${bot.name}${bot.unreadChats ? `, ${bot.unreadChats} unread ${bot.unreadChats === 1 ? "chat" : "chats"}` : ""}`} testID={`pinned-bot-${bot.id}`}
        disabled={!foreground} onPress={() => { void open(bot.id); }} className="w-20 items-center gap-1 rounded-lg py-2 active:bg-muted">
        <View>
          <BotAvatar bot={bot} size={56} motion={botRowMotion(bot, Date.now())} />
          {bot.unreadChats > 0 && <Text className="absolute -right-2 -top-1 rounded-full bg-primary px-1.5 text-xs font-bold text-primary-foreground">{bot.unreadChats}</Text>}
        </View>
        <Text numberOfLines={1} className="px-1 text-sm text-foreground">{bot.name}</Text>
      </Pressable>)}
    </ScrollView>
    {failed && <Text accessibilityRole="alert" className="px-1.5 text-destructive">Could not open the chat. Try again.</Text>}
  </View>;
}

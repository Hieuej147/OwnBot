import { useIsFocused, useRouter } from "expo-router";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, FlatList, Pressable, View } from "react-native";
import { Text } from "../shared/text";
import { createChat, mobileChatsKey } from "../../lib/inbox/inbox";
import { useBots } from "../../lib/inbox/use-inbox";
import { useSession } from "../../lib/session/session";
import { useAuth, useSessionServices } from "../../lib/session/session-root";
import { BotAvatar } from "../shared/bot-avatar";
import { Button } from "../shared/button";
import { Icon } from "../shared/icon";
import { SafeArea } from "../shared/safe-area";
import { Skeleton } from "../shared/skeleton";
import { IconButton, ScreenHeader } from "./screen-header";

export function NewChatScreen() {
  return useAuth().state.status === "signed-in" ? <BotPicker /> : null;
}

function BotPicker() {
  const router = useRouter();
  const focused = useIsFocused();
  const client = useQueryClient();
  const { request, foreground } = useSession();
  const { lifetime } = useSessionServices();
  const bots = useBots(focused);
  const opening = useRef<AbortController | undefined>(undefined);
  const [selected, setSelected] = useState<string>();
  const [error, setError] = useState(false);
  useEffect(() => () => { opening.current?.abort(); }, [focused, foreground]);

  async function choose(botId: string) {
    if (opening.current || !focused || !foreground || foreground.aborted) return;
    const attempt = new AbortController();
    opening.current = attempt;
    setSelected(botId);
    setError(false);
    const signal = AbortSignal.any([attempt.signal, foreground, lifetime]);
    try {
      const thread = await createChat(request, botId, signal);
      if (signal.aborted) return;
      client.setQueryData(["mobile", "chat", thread.id], thread);
      void client.invalidateQueries({ queryKey: mobileChatsKey, refetchType: "none" });
      router.replace({ pathname: "/chat/[threadId]", params: { threadId: thread.id } });
    } catch { if (!signal.aborted) setError(true); }
    finally {
      if (opening.current === attempt) { opening.current = undefined; setSelected(undefined); }
    }
  }

  return (
    <SafeArea className="flex-1 bg-background">
      <ScreenHeader title="New chat" back={() => router.back()}>
        <IconButton icon="plus" label="New bot" testID="new-bot" onPress={() => router.push("/new-bot")} />
      </ScreenHeader>
      {error && <Text accessibilityRole="alert" className="mx-4 my-3 text-destructive">
        Could not start a chat. Check your connection and chat list before trying again.
      </Text>}
      <FlatList data={bots.data ?? []} keyExtractor={(bot) => bot.id} contentContainerClassName="px-4"
        ListHeaderComponent={<Pressable accessibilityRole="button" testID="new-group" onPress={() => router.push("/new-group")}
          className="min-h-18 flex-row items-center gap-3 rounded-lg px-0.5 py-2 active:bg-muted">
          <View className="size-13 items-center justify-center rounded-full bg-muted"><Icon name="users" className="text-foreground" /></View>
          <Text className="flex-1 text-lg font-semibold text-foreground">New group</Text>
          <Icon name="right" className="text-muted-foreground" />
        </Pressable>}
        renderItem={({ item: bot }) => (
          <Pressable accessibilityRole="button" accessibilityLabel={`Start a chat with ${bot.name}`}
            accessibilityState={{ disabled: !!selected || !foreground, busy: selected === bot.id }} testID={`new-chat-bot-${bot.id}`}
            disabled={!!selected || !foreground} onPress={() => { void choose(bot.id); }}
            className="min-h-18 flex-row items-center gap-3 rounded-lg px-0.5 py-2 active:bg-muted">
            <BotAvatar bot={bot} size={52} />
            <Text className="flex-1 text-lg font-semibold text-foreground">{bot.name}</Text>
            {selected === bot.id ? <ActivityIndicator colorClassName="accent-muted-foreground" /> : <Icon name="right" className="text-muted-foreground" />}
          </Pressable>
        )}
        ListEmptyComponent={<View className="gap-4 py-4">
          {bots.isError ? <>
            <Text className="text-muted-foreground">Could not load bots. Check your connection.</Text>
            <Button label="Retry" secondary onPress={() => { void bots.refetch(); }} disabled={!foreground} />
          </> : bots.isPending ? <Skeleton label="Loading bots" layout="bots" /> :
            <Text className="text-muted-foreground">No bots are available. Ask your host owner for chat access.</Text>}
        </View>} />
    </SafeArea>
  );
}

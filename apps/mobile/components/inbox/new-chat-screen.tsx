import { useIsFocused, useRouter } from "expo-router";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, FlatList, Pressable, StyleSheet, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useTheme } from "../../lib/appearance/theme";
import { createChat, mobileChatsKey } from "../../lib/inbox/inbox";
import { useBots } from "../../lib/inbox/use-inbox";
import { useSession } from "../../lib/session/session";
import { useAuth, useSessionServices } from "../../lib/session/session-root";
import { BotAvatar } from "../shared/bot-avatar";
import { Button } from "../shared/button";
import { Icon } from "../shared/icon";
import { ScreenHeader } from "./screen-header";

export function NewChatScreen() {
  return useAuth().state.status === "signed-in" ? <BotPicker /> : null;
}

function BotPicker() {
  const theme = useTheme();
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
    <SafeAreaView style={[styles.page, { backgroundColor: theme.background }]}>
      <ScreenHeader title="New chat" back={() => router.back()} />
      {error && <Text accessibilityRole="alert" style={[styles.notice, { color: theme.error }]}>
        Could not start a chat. Check your connection and chat list before trying again.
      </Text>}
      <FlatList data={bots.data ?? []} keyExtractor={(bot) => bot.id} contentContainerStyle={styles.list}
        renderItem={({ item: bot }) => (
          <Pressable accessibilityRole="button" accessibilityLabel={`Start a chat with ${bot.name}`}
            accessibilityState={{ disabled: !!selected || !foreground, busy: selected === bot.id }} testID={`new-chat-bot-${bot.id}`}
            disabled={!!selected || !foreground} onPress={() => { void choose(bot.id); }}
            style={({ pressed }) => [styles.row, { backgroundColor: pressed ? theme.muted : theme.background }]}>
            <BotAvatar bot={bot} size={52} />
            <Text style={[styles.name, { color: theme.text }]}>{bot.name}</Text>
            {selected === bot.id ? <ActivityIndicator color={theme.secondary} /> : <Icon name="right" color={theme.secondary} />}
          </Pressable>
        )}
        ListEmptyComponent={<View style={styles.empty}>
          {bots.isError ? <>
            <Text style={{ color: theme.secondary }}>Could not load bots. Check your connection.</Text>
            <Button label="Retry" secondary onPress={() => { void bots.refetch(); }} disabled={!foreground} />
          </> : bots.isPending ? <ActivityIndicator color={theme.secondary} accessibilityLabel="Loading bots" /> :
            <Text style={{ color: theme.secondary }}>No bots are available. Ask your host owner for chat access.</Text>}
        </View>} />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1 }, list: { paddingHorizontal: 16 },
  row: { minHeight: 72, flexDirection: "row", alignItems: "center", paddingVertical: 8, gap: 12, paddingHorizontal: 2, borderRadius: 10 },
  name: { flex: 1, fontSize: 17, fontWeight: "600" }, empty: { paddingVertical: 16, gap: 16 },
  notice: { marginHorizontal: 16, marginVertical: 12 },
});

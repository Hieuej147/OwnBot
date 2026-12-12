import { useCallback, useMemo, useState } from "react";
import { useFocusEffect, useIsFocused, useRouter } from "expo-router";
import { ActivityIndicator, BackHandler, FlatList, Pressable, RefreshControl, StyleSheet, Text, TextInput, View, type ListRenderItem } from "react-native";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import { useTheme } from "../../lib/appearance/theme";
import { chatRows } from "../../lib/inbox/inbox";
import { useInbox } from "../../lib/inbox/use-inbox";
import { useAuth } from "../../lib/session/session-root";
import { WaitingList } from "../approvals/waiting-list";
import { BotAvatar } from "../shared/bot-avatar";
import { Button } from "../shared/button";
import { IconButton, ScreenHeader } from "./screen-header";

function relativeTime(date: string) {
  const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(date)) / 60_000));
  if (!Number.isFinite(minutes)) return "";
  if (minutes === 0) return "Just now";
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)} hr ago`;
  if (minutes < 2880) return "Yesterday";
  return `${Math.floor(minutes / 1440)} days ago`;
}

export function HomeScreen() {
  const { state } = useAuth();
  const theme = useTheme();
  if (state.status === "signed-in") return <InboxScreen key={`${state.session.origin}/${state.session.userId}`} />;
  if (state.status === "loading") return (
    <View style={styles.center}><ActivityIndicator color={theme.secondary} accessibilityLabel="Opening OwnBot" /></View>
  );
  return null;
}

function InboxScreen() {
  const theme = useTheme();
  const { bottom } = useSafeAreaInsets();
  const router = useRouter();
  const focused = useIsFocused();
  const [searching, setSearching] = useState(false);
  const [search, setSearch] = useState("");
  const { inbox, loading, offline, showingSaved, cursor, loadMore, paging, pageError, refresh, manual } = useInbox(focused);
  const rows = useMemo(() => chatRows(inbox, search), [inbox, search]);

  const closeSearch = useCallback(() => { setSearching(false); setSearch(""); }, []);
  useFocusEffect(useCallback(() => {
    if (!searching) return;
    const back = BackHandler.addEventListener("hardwareBackPress", () => { closeSearch(); return true; });
    return () => back.remove();
  }, [closeSearch, searching]));

  const openChat = useCallback((threadId: string) => router.push({ pathname: "/chat/[threadId]", params: { threadId } }), [router]);
  const renderRow = useCallback<ListRenderItem<ReturnType<typeof chatRows>[number]>>(({ item }) => {
    const { thread, bot, title } = item;
    const time = relativeTime(thread.updatedAt);
    const running = !offline && !showingSaved && !!bot?.activity.running;
    const name = bot?.name ?? "OwnBot";
    return (
      <Pressable testID={`chat-row-${thread.id}`} accessibilityRole="button"
        accessibilityLabel={[title, name, time, running ? "Bot is running" : null].filter(Boolean).join(", ")}
        onPress={() => openChat(thread.id)}
        style={({ pressed }) => [styles.row, { backgroundColor: pressed ? theme.muted : theme.background }]}>
        <BotAvatar bot={bot ?? { name, avatar: null }} size={52} />
        <View style={styles.rowText}>
          <Text numberOfLines={1} style={[styles.chatTitle, { color: theme.text }]}>{title}</Text>
          <Text numberOfLines={1} style={{ color: theme.secondary }}>{name}</Text>
        </View>
        <View style={styles.rowEnd}>
          <Text style={{ color: theme.secondary }}>{time}</Text>
          {running && <View style={[styles.dot, { backgroundColor: theme.primary }]} />}
        </View>
      </Pressable>
    );
  }, [offline, openChat, showingSaved, theme]);

  return (
    <SafeAreaView style={[styles.page, { backgroundColor: theme.background }]}>
      <ScreenHeader title="Chats">
        <IconButton icon={searching ? "close" : "search"} label={searching ? "Close search" : "Search chats"}
          onPress={searching ? closeSearch : () => setSearching(true)} />
        <IconButton icon="settings" label="Settings" testID="settings" onPress={() => router.push("/settings")} />
      </ScreenHeader>
      {searching && <TextInput autoFocus value={search} onChangeText={setSearch} accessibilityLabel="Search chats"
        placeholder="Search chats" placeholderTextColor={theme.secondary} returnKeyType="search"
        style={[styles.search, { backgroundColor: theme.muted, color: theme.text }]} />}
      {offline && <Text accessibilityLiveRegion="polite" testID="offline-inbox" style={[styles.notice, { color: theme.secondary }]}>
        {rows.length || showingSaved ? "Cannot reach OwnBot. Showing the last loaded chats." : "Cannot reach OwnBot. Check your connection and pull to retry."}
      </Text>}
      <FlatList testID="chat-list" data={rows} keyExtractor={(row) => row.thread.id} renderItem={renderRow}
        keyboardShouldPersistTaps="handled" contentContainerStyle={styles.list}
        refreshControl={<RefreshControl refreshing={manual} onRefresh={() => { void refresh(); }}
          colors={[theme.primary]} tintColor={theme.primary} />}
        ListHeaderComponent={focused ? <WaitingList openChat={openChat} /> : undefined}
        ListEmptyComponent={loading ? <ActivityIndicator style={styles.notice} color={theme.secondary} accessibilityLabel="Loading chats" /> :
          !offline || searching ? <Text style={[styles.notice, { color: theme.secondary }]}>
            {search.trim() ? "No loaded chats match your search." : "No chats yet. Start one with a bot."}
          </Text> : undefined}
        ListFooterComponent={cursor ? <View style={styles.footer}>
          <Button label={paging ? "Loading chats…" : pageError ? "Retry older chats" : "Load older chats"} secondary disabled={paging}
            onPress={() => { void loadMore(); }} />
        </View> : undefined} />
      <View style={[styles.newChat, { bottom: bottom + 16 }]}>
        <IconButton icon="plus" primary label="New chat" testID="new-chat" onPress={() => router.push("/new-chat")} />
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1 }, center: { flex: 1, justifyContent: "center" },
  list: { flexGrow: 1, paddingHorizontal: 12, paddingBottom: 76 },
  search: { fontSize: 16, minHeight: 48, marginHorizontal: 16, marginBottom: 8, borderRadius: 12, paddingHorizontal: 14 },
  notice: { marginHorizontal: 18, marginVertical: 12, fontSize: 15 },
  row: { minHeight: 72, flexDirection: "row", alignItems: "center", paddingVertical: 8, paddingHorizontal: 6, gap: 12, borderRadius: 10 },
  rowText: { flex: 1, gap: 3 }, chatTitle: { fontSize: 17, fontWeight: "600" },
  rowEnd: { alignItems: "flex-end", flexShrink: 1, gap: 6 }, dot: { width: 8, height: 8, borderRadius: 4 },
  newChat: { position: "absolute", right: 20, elevation: 3, borderRadius: 24 },
  footer: { paddingHorizontal: 6, paddingTop: 12 },
});

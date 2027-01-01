import { memo, useCallback, useMemo, useState } from "react";
import { useFocusEffect, useIsFocused, useRouter } from "expo-router";
import { BackHandler, FlatList, Pressable, RefreshControl, View, type ListRenderItem } from "react-native";
import { Text, TextInput } from "../shared/text";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useGroups } from "../../lib/groups/queries";
import { chatRows, inboxRows } from "../../lib/inbox/inbox";
import { useInbox } from "../../lib/inbox/use-inbox";
import { useAuth } from "../../lib/session/session-root";
import type { ChannelRecord, ThreadRecord } from "@ownbot/contracts";
import { WaitingList } from "../approvals/waiting-list";
import { GroupAvatar } from "../groups/group-avatar";
import { SessionScreen } from "../session/session-screen";
import { AvatarLoading } from "../shared/avatar-loading";
import { BotAvatar } from "../shared/bot-avatar";
import { chatRowMotion } from "../../lib/avatar/bot-motion";
import { Button } from "../shared/button";
import { Icon } from "../shared/icon";
import { SafeArea } from "../shared/safe-area";
import { Skeleton } from "../shared/skeleton";
import { ChatActions } from "./chat-actions";
import { PinnedBots } from "./pinned-bots";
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
  if (state.status === "signed-in") return <InboxScreen key={`${state.session.origin}/${state.session.userId}`} />;
  if (state.status === "loading") return <AvatarLoading motion="hatch" label="Opening OwnBot" opening />;
  return <SessionScreen />;
}

function InboxScreen() {
  const { bottom } = useSafeAreaInsets();
  const router = useRouter();
  const focused = useIsFocused();
  const [searching, setSearching] = useState(false);
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<ThreadRecord>();
  const { inbox, loading, pending, offline, showingSaved, cursor, loadMore, paging, pageError, refresh, manual } = useInbox(focused);
  const groups = useGroups(focused);
  const { data: groupList, refetch: refetchGroups } = groups;
  const rows = useMemo(() => inboxRows(chatRows(inbox, search), groupList ?? [], search), [groupList, inbox, search]);

  const closeSearch = useCallback(() => { setSearching(false); setSearch(""); }, []);
  useFocusEffect(useCallback(() => {
    if (!searching) return;
    const back = BackHandler.addEventListener("hardwareBackPress", () => { closeSearch(); return true; });
    return () => back.remove();
  }, [closeSearch, searching]));

  const openChat = useCallback((threadId: string) => router.push({ pathname: "/chat/[threadId]", params: { threadId } }), [router]);
  const openGroup = useCallback((groupId: string) => router.push({ pathname: "/group/[groupId]", params: { groupId } }), [router]);
  // Rows are memoized components: a screen re-render (focus, navigation) redraws only the rows whose chat changed.
  const live = !offline && !showingSaved;
  const renderRow = useCallback<ListRenderItem<(typeof rows)[number]>>(({ item }) => "group" in item
    ? <GroupRow group={item.group} bots={inbox.bots} open={openGroup} />
    : <ChatRow thread={item.chat.thread} bot={item.chat.bot} title={item.chat.title} live={live} open={openChat} select={setSelected} />,
  [inbox.bots, live, openChat, openGroup]);

  return (
    <SafeArea className="flex-1 bg-background">
      <ScreenHeader title="Chats">
        <IconButton icon={searching ? "close" : "search"} label={searching ? "Close search" : "Search chats"}
          onPress={searching ? closeSearch : () => setSearching(true)} />
        <IconButton icon="settings" label="Settings" testID="settings" onPress={() => router.push("/settings")} />
      </ScreenHeader>
      {!searching && <View className="mx-4 mb-2 flex-row flex-wrap gap-2">
        <View accessibilityRole="tablist" className="flex-row gap-2">
          <Pressable accessibilityRole="tab" accessibilityState={{ selected: true }} className="min-h-11 justify-center rounded-full bg-primary px-4">
            <Text className="font-semibold text-primary-foreground">Chats</Text>
          </Pressable>
          <Pressable accessibilityRole="tab" accessibilityState={{ selected: false }} onPress={() => router.push("/tasks")}
            className="min-h-11 justify-center rounded-full border border-border bg-card px-4">
            <Text className="font-semibold text-foreground">Tasks</Text>
          </Pressable>
        </View>
        <Pressable accessibilityRole="button" testID="search-messages" onPress={() => router.push("/search")}
          className="min-h-11 justify-center rounded-full border border-border bg-card px-4 active:bg-muted">
          <Text className="font-semibold text-foreground">Search messages</Text>
        </Pressable>
      </View>}
      {searching && <TextInput autoFocus value={search} onChangeText={setSearch} accessibilityLabel="Search chats"
        placeholder="Search chats" placeholderTextColorClassName="accent-muted-foreground" returnKeyType="search"
        className="mx-4 mb-2 min-h-12 rounded-full border border-border bg-card px-5 text-base text-foreground" />}
      {offline && <Text accessibilityLiveRegion="polite" testID="offline-inbox" className="mx-4.5 my-3 text-muted-foreground">
        {rows.length || showingSaved ? "Cannot reach OwnBot. Showing the last loaded chats." : "Cannot reach OwnBot. Check your connection and pull to retry."}
      </Text>}
      <FlatList testID="chat-list" data={rows} keyExtractor={(row) => row.key} renderItem={renderRow}
        keyboardShouldPersistTaps="handled" contentContainerClassName="grow px-3 pb-24"
        refreshControl={<RefreshControl refreshing={manual} onRefresh={() => { void refresh(); void refetchGroups(); }}
          colorsClassName="accent-primary" tintColorClassName="accent-primary" />}
        ListHeaderComponent={<>
          {!searching && <PinnedBots bots={inbox.bots} openChat={openChat} />}
          {focused && <WaitingList openChat={openChat} />}
        </>}
        ListEmptyComponent={loading ? <View><Skeleton className="px-1.5 py-1" label="Loading chats" layout="chats" /></View> :
          !pending && (!offline || searching) ? <Text className="mx-4.5 my-3 text-muted-foreground">
            {search.trim() ? "No loaded chats match your search." : "No chats yet. Start one with a bot."}
          </Text> : undefined}
        ListFooterComponent={cursor ? <View className="px-1.5 pt-3">
          <Button label={paging ? "Loading chats…" : pageError ? "Retry older chats" : "Load older chats"} secondary disabled={paging}
            onPress={() => { void loadMore(); }} />
        </View> : undefined} />
      <View className="absolute inset-x-4" style={{ bottom: bottom + 12 }}>
        <Pressable accessibilityRole="button" accessibilityLabel="New chat" testID="new-chat" onPress={() => router.push("/new-chat")}
          className="min-h-14 flex-row items-center gap-3 rounded-full border border-border bg-card py-1.5 pl-5 pr-1.5 shadow-md active:bg-muted">
          <Text className="flex-1 text-base text-muted-foreground">Start a new chat…</Text>
          <View className="size-11 items-center justify-center rounded-full bg-primary">
            <Icon name="plus" className="text-primary-foreground" />
          </View>
        </Pressable>
      </View>
      {selected && <ChatActions thread={selected} onClose={() => setSelected(undefined)} onArchived={() => setSelected(undefined)} />}
    </SafeArea>
  );
}

type InboxBot = ReturnType<typeof useInbox>["inbox"]["bots"][number];

const ChatRow = memo(function ChatRow({ thread, bot, title, live, open, select }: {
  thread: ThreadRecord; bot: InboxBot | undefined; title: string; live: boolean;
  open: (threadId: string) => void; select: (thread: ThreadRecord) => void;
}) {
  const time = relativeTime(thread.updatedAt);
  const running = live && !!bot?.activity.chats.find((chat) => chat.threadId === thread.id)?.run;
  const name = bot?.name ?? "OwnBot";
  return (
    <Pressable testID={`chat-row-${thread.id}`} accessibilityRole="button"
      accessibilityLabel={[title, thread.unread ? "Unread" : null, name, time, running ? "Bot is running" : null].filter(Boolean).join(", ")}
      onPress={() => open(thread.id)} onLongPress={() => select(thread)}
      accessibilityActions={[{ name: "longpress", label: "Chat options" }]}
      onAccessibilityAction={({ nativeEvent }) => { if (nativeEvent.actionName === "longpress") select(thread); }}
      className="min-h-18 flex-row items-center gap-3 rounded-2xl px-2 py-2.5 active:bg-muted">
      <BotAvatar bot={bot ?? { name, avatar: null }} size={52} motion={live ? chatRowMotion(bot, thread.id, Date.now()) : undefined} />
      <View className="flex-1 gap-0.5">
        <View className="flex-row items-center gap-2">
          {thread.unread && <View className="size-2 shrink-0 rounded-full bg-working" />}
          <Text numberOfLines={1} className={thread.unread ? "shrink text-[17px] font-semibold text-foreground" : "shrink text-[17px] text-foreground"}>{title}</Text>
        </View>
        <Text numberOfLines={1} className="text-muted-foreground">{running && <Text className="font-medium text-working">Working · </Text>}{name}</Text>
      </View>
      <View className="shrink items-end gap-1.5">
        <Text className="text-sm text-muted-foreground">{time}</Text>
      </View>
    </Pressable>
  );
});

const GroupRow = memo(function GroupRow({ group, bots, open }: { group: ChannelRecord; bots: InboxBot[]; open: (groupId: string) => void }) {
  const time = relativeTime(group.updatedAt);
  const names = group.members.map(({ name }) => name).join(", ") || "No bots yet";
  return <Pressable testID={`group-row-${group.id}`} accessibilityRole="button" accessibilityLabel={[group.name, "Group", names, time].join(", ")}
    onPress={() => open(group.id)} className="min-h-18 flex-row items-center gap-3 rounded-2xl px-2 py-2.5 active:bg-muted">
    <GroupAvatar group={group} bots={bots} size={52} />
    <View className="flex-1 gap-0.5">
      <Text numberOfLines={1} className="text-lg font-semibold text-foreground">{group.name}</Text>
      <Text numberOfLines={1} className="text-muted-foreground">{names}</Text>
    </View>
    <Text className="text-muted-foreground">{time}</Text>
  </Pressable>;
});

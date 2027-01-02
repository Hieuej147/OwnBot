import { stopTargets } from "@ownbot/client-core";
import { ChannelIdSchema, plainMentionText, type ChannelMessage, type ChannelRecord } from "@ownbot/contracts";
import { useIsFocused, useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useMemo, useState, type ReactNode } from "react";
import { ActivityIndicator, FlatList, View, type ListRenderItem } from "react-native";
import { Text } from "../shared/text";
import { HostResponseError } from "../../lib/api/json";
import { showInitialLoading } from "../../lib/appearance/initial-loading";
import { dropTask, groupFailure, resumeTask, stopTask, updateGroup } from "../../lib/groups/api";
import { useGroup, useGroupChanged, useGroupHistory, useGroupWork, useReadOpenGroup } from "../../lib/groups/queries";
import { useBots } from "../../lib/inbox/use-inbox";
import { useSession } from "../../lib/session/session";
import { useAuth } from "../../lib/session/session-root";
import { copyText } from "../content/primitives";
import { useSelectText } from "../content/select-text";
import { selectableText } from "../../lib/content/selectable-text";
import { IconButton, ScreenHeader } from "../inbox/screen-header";
import { Button } from "../shared/button";
import { Sheet, SheetItem } from "../shared/form";
import { SafeArea } from "../shared/safe-area";
import { Skeleton } from "../shared/skeleton";
import { GroupComposer } from "./group-composer";
import { GroupMessage } from "./group-message";
import { GroupWork } from "./group-work";

const anchor = { minIndexForVisible: 0, autoscrollToTopThreshold: 80 };

/** Loads the group named in the route, then shows its screen. */
export function GroupRoute({ children }: { children: (group: ChannelRecord) => ReactNode }) {
  const { groupId } = useLocalSearchParams<{ groupId: string }>();
  const id = ChannelIdSchema.safeParse(groupId).data;
  const signedIn = useAuth().state.status === "signed-in";
  return signedIn ? <LoadedGroup key={id} id={id ?? ""}>{children}</LoadedGroup> : null;
}

function LoadedGroup({ id, children }: { id: string; children: (group: ChannelRecord) => ReactNode }) {
  const router = useRouter();
  const query = useGroup(id);
  const { data, error, refetch } = query;
  const missing = error instanceof HostResponseError && error.status === 404;
  return <SafeArea className="flex-1 bg-background">
    {data && !missing ? children(data) : <>
      <ScreenHeader title="Group" back={() => router.back()} />
      {error ? <View className="gap-3 px-5">
        <Text accessibilityRole="alert" className="text-muted-foreground">{missing ? "This group no longer exists." : "Could not open the group. Check your connection."}</Text>
        {!missing && <Button label="Retry" secondary onPress={() => { void refetch(); }} />}
      </View> : showInitialLoading(query) && <Skeleton className="flex-1 justify-end px-4 py-3" label="Opening group" layout="group" />}
    </>}
  </SafeArea>;
}

export function GroupScreen() {
  return <GroupRoute>{(group) => <OpenGroup group={group} />}</GroupRoute>;
}

function OpenGroup({ group }: { group: ChannelRecord }) {
  const router = useRouter();
  const focused = useIsFocused();
  const { request } = useSession();
  const botList = useBots(focused).data;
  const bots = useMemo(() => botList ?? [], [botList]);
  const history = useGroupHistory(group.id, focused);
  useReadOpenGroup(group.id, history.messages[0]?.seq, focused);
  const { open, stopped, failed } = useGroupWork(group.id, focused);
  const changed = useGroupChanged(group.id);
  const [selected, setSelected] = useState<ChannelMessage>();
  const selection = useSelectText();
  const [replyTo, setReplyTo] = useState<ChannelMessage>();
  const [stopping, setStopping] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const { members } = group;
  const workers = useMemo(() => members.filter(({ botId }) => bots.some(({ id }) => id === botId)), [bots, members]);
  const nameOf = useCallback((botId: string) => members.find((member) => member.botId === botId)?.name
    ?? bots.find(({ id }) => id === botId)?.name ?? "A former member", [bots, members]);
  const byId = useMemo(() => new Map(history.messages.map((message) => [message.id, message])), [history.messages]);

  async function act(work: () => Promise<unknown>) {
    setError(undefined);
    try { await work(); } catch (cause) { setError(groupFailure(cause)); }
    await changed();
  }
  const stop = useCallback((taskIds: readonly string[]) => {
    setStopping((current) => new Set([...current, ...taskIds]));
    void act(() => Promise.all(taskIds.map((taskId) => stopTask(request, group.id, taskId))))
      .finally(() => setStopping((current) => new Set([...current].filter((id) => !taskIds.includes(id)))));
  }, [changed, group.id, request]);
  async function settle(work: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    await act(work);
    setBusy(false);
  }
  const stopOne = useCallback((taskId: string) => stop([taskId]), [stop]);
  const targets = stopTargets(open).filter((id) => !stopping.has(id));
  const renderMessage = useCallback<ListRenderItem<ChannelMessage>>(({ item }) => <GroupMessage message={item} bots={bots} open={open} stopping={stopping}
    replied={item.replyToMessageId ? byId.get(item.replyToMessageId) : undefined} hasMembers={workers.length > 0} nameOf={nameOf}
    onOptions={setSelected} onStop={stopOne} />, [bots, byId, nameOf, open, stopOne, stopping, workers.length]);

  return <View className="flex-1">
    <ScreenHeader title={group.name} back={() => router.back()}>
      <IconButton icon="settings" label="Group settings" testID="group-settings" onPress={() => router.push({ pathname: "/group/[groupId]/settings", params: { groupId: group.id } })} />
    </ScreenHeader>
    <FlatList testID="group-history" className="flex-1" contentContainerClassName="px-4 py-3" inverted data={history.messages} renderItem={renderMessage}
      keyExtractor={({ id }) => id} maintainVisibleContentPosition={anchor} keyboardShouldPersistTaps="handled" windowSize={9}
      ListEmptyComponent={showInitialLoading(history) ? <View><Skeleton label="Loading messages" layout="groupMessages" /></View> : undefined}
      onEndReachedThreshold={0.5} onEndReached={() => { if (history.hasNextPage && !history.isFetchingNextPage && !history.isError) void history.fetchNextPage(); }}
      ListFooterComponent={history.isFetchingNextPage ? <ActivityIndicator colorClassName="accent-muted-foreground" accessibilityLabel="Loading older messages" /> : undefined} />
    {!history.isPending && !history.messages.length && !history.isError && <Text className="px-5 py-3 text-muted-foreground">
      {workers.length ? "Write to the group. Start with @ to ask a bot." : "This group has no bots yet. Add some in its settings."}</Text>}
    {(history.isError || failed) && <View className="px-4 py-2"><Button label="Could not load everything. Try again" secondary onPress={() => { void changed(); }} /></View>}
    {error && <Text accessibilityRole="alert" className="px-4 py-2 text-destructive">{error}</Text>}
    {group.archivedAt ? <View className="gap-2 border-t border-border p-4">
      <Text className="text-muted-foreground">This group is archived. Its history is kept.</Text>
      <Button label="Restore group" disabled={busy} onPress={() => { void settle(() => updateGroup(request, group.id, { archived: false })); }} />
    </View> : <>
      <GroupWork open={open} stopped={stopped} members={workers} bots={bots} busy={busy} nameOf={nameOf}
        openChat={(threadId) => router.push({ pathname: "/chat/[threadId]", params: { threadId } })}
        onResume={(taskId, botId) => { void settle(() => resumeTask(request, group.id, taskId, botId)); }}
        onDrop={(taskId) => { void settle(() => dropTask(request, group.id, taskId)); }} />
      <GroupComposer groupId={group.id} members={workers} replyTo={replyTo} onReplyDone={() => setReplyTo(undefined)} onSent={changed}
        onStopAll={targets.length ? () => stop(targets) : undefined} />
    </>}
    <Sheet title="Message" open={!!selected} onClose={() => setSelected(undefined)} onDismiss={selection.onDismiss}>
      {!group.archivedAt && <SheetItem icon="back" label="Reply" testID="group-reply" onPress={() => { setReplyTo(selected); setSelected(undefined); }} />}
      <SheetItem icon="copy" label="Copy text" onPress={() => { if (selected) copyText(plainMentionText(selected.text)); setSelected(undefined); }} />
      <SheetItem icon="cursorText" label="Select text" testID="group-select" onPress={() => {
        if (selected) {
          const text = plainMentionText(selected.text);
          selection.select(selected.kind === "message" && selected.author.kind === "bot" ? selectableText(text) : text);
        }
        setSelected(undefined);
      }} />
    </Sheet>
    {selection.sheet}
  </View>;
}

import type { ThreadMessage, ThreadRuntime } from "@assistant-ui/react-native";
import type { BotMailboxEntry, ThreadHistoryResponse } from "@ownbot/contracts";
import { providerRetryLabel, subscribeProviderRetry, taskReportsByMessage } from "@ownbot/client-core";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AccessibilityInfo, FlatList, Text, View, type ListRenderItem, type ListViewToken } from "react-native";
import { createFramedStore } from "../../lib/chat/framed-store";
import { createViewport } from "../../lib/chat/viewport";
import { projectTranscript, sameList, type TranscriptRow } from "../../lib/chat/transcript-parts";
import type { SurfaceForm } from "../../lib/content/form-state";
import { MessageRow } from "./message-parts";
import { Skeleton } from "../shared/skeleton";
import { ChatTaskReports } from "../tasks/chat-task-card";

const anchor = { minIndexForVisible: 0, autoscrollToTopThreshold: 80 };
const visibility = { viewAreaCoveragePercentThreshold: 1 };
const messageKey = ({ message }: TranscriptRow) => message.id;
const scheduleFrame = (flush: () => void) => {
  const frame = requestAnimationFrame(flush);
  return () => cancelAnimationFrame(frame);
};

function lastUserMessage(messages: readonly ThreadMessage[]) {
  for (let index = messages.length - 1; index >= 0; index--) if (messages[index]!.role === "user") return messages[index]!.id;
  return undefined;
}

export const Transcript = memo(function Transcript({ thread, threadId, delivery, loading, reportHistory, readHead, readMessageId, readSeq, onVisibleSeq }: {
  thread: ThreadRuntime;
  threadId: string;
  delivery: BotMailboxEntry | undefined;
  loading: boolean;
  reportHistory?: Pick<ThreadHistoryResponse, "taskReports" | "messages"> | undefined;
  readHead: string | null | undefined;
  readMessageId: string | undefined;
  readSeq: number | undefined;
  onVisibleSeq: (seq: number | undefined) => void;
}) {
  const store = useMemo(() => createFramedStore(() => thread.getState().messages, thread.subscribe, scheduleFrame), [thread]);
  const messages = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const running = useSyncExternalStore(thread.subscribe, () => thread.getState().isRunning);
  const retry = useSyncExternalStore(subscribeProviderRetry, () => providerRetryLabel(threadId));
  const newest = messages.at(-1);
  const thinking = running && (retry || newest?.role !== "assistant" || !newest.content.some((part) => part.type === "text" && part.text ||
    part.type === "tool-call" || part.type === "data"));
  const previous = useRef<ReadonlyMap<string, TranscriptRow>>(new Map());
  const data = useMemo(() => {
    const projected = projectTranscript(messages);
    return projected.filter(({ message, surfaces, steps, attachments, plan, tasks }) => message.role !== "system" &&
      (plan || surfaces.length > 0 || steps.length > 0 || attachments.length > 0 || tasks.length > 0 ||
        message.content.some((part) => part.type === "text" && part.text))).map((row) => {
          const old = previous.current.get(row.message.id);
          return old?.message === row.message && sameList(old.steps, row.steps) && sameList(old.surfaces, row.surfaces)
            && sameList(old.attachments, row.attachments) && old.plan === row.plan
            && old.tasks.length === row.tasks.length && old.tasks.every((task, index) =>
              task.id === row.tasks[index]?.id && task.callId === row.tasks[index]?.callId) ? old : row;
        }).reverse();
  }, [messages]);
  const reports = useMemo(() => taskReportsByMessage(reportHistory?.taskReports,
    [...data].reverse().map(({ message }) => message), reportHistory?.messages), [data, reportHistory]);
  const latest = useRef(data);
  useLayoutEffect(() => {
    previous.current = new Map(data.map((row) => [row.message.id, row]));
    latest.current = data;
  }, [data]);
  const list = useRef<FlatList<TranscriptRow>>(null);
  const sent = lastUserMessage(messages);
  const lastSent = useRef(sent);
  useEffect(() => {
    // Sending shows the new message even when the reader had scrolled up.
    if (sent !== lastSent.current) list.current?.scrollToOffset({ offset: 0, animated: false });
    lastSent.current = sent;
  }, [sent]);
  const [reduceMotion, setReduceMotion] = useState(true);
  useEffect(() => {
    let active = true;
    const listener = AccessibilityInfo.addEventListener("reduceMotionChanged", setReduceMotion);
    void AccessibilityInfo.isReduceMotionEnabled().then((reduced) => { if (active) setReduceMotion(reduced); }).catch(() => undefined);
    return () => { active = false; listener.remove(); };
  }, []);
  const forms = useMemo(() => new Map<string, SurfaceForm>(), [threadId]);
  const viewport = useMemo(createViewport, []);
  const [visibleKeys, setVisibleKeys] = useState<ReadonlySet<string>>(() => new Set());
  useLayoutEffect(() => {
    if (readMessageId !== undefined) {
      onVisibleSeq(visibleKeys.has(readMessageId) ? readSeq : undefined);
      return;
    }
    const imported = readHead === null || messages.some((message) => message.id === readHead);
    const newest = data[0];
    onVisibleSeq(imported && (!newest || visibleKeys.has(messageKey(newest))) ? readSeq : undefined);
  }, [data, messages, onVisibleSeq, readHead, readMessageId, readSeq, visibleKeys]);
  const viewChanged = useCallback(({ viewableItems }: { viewableItems: ListViewToken[] }) => {
    setVisibleKeys(new Set(viewableItems.map(({ key }) => key)));
    const indices = viewableItems.flatMap(({ index }) => typeof index === "number" ? [index] : []);
    if (!indices.length) { viewport.update([]); return; }
    const neighbors = latest.current.slice(Math.max(0, Math.min(...indices) - 2), Math.max(...indices) + 3);
    viewport.update([...viewableItems.map(({ key }) => key), ...neighbors.map(messageKey)]);
  }, [viewport]);
  const renderMessage = useCallback<ListRenderItem<TranscriptRow>>(({ item }) => <View>
    <MessageRow row={item} forms={forms} viewport={viewport} threadId={threadId} reduceMotion={reduceMotion} />
    <ChatTaskReports reports={reports.get(item.message.id)} />
  </View>, [forms, reduceMotion, reports, threadId, viewport]);
  return <FlatList ref={list} className="flex-1" contentContainerClassName="px-4 py-3" testID="chat-transcript"
    data={data} renderItem={renderMessage} keyExtractor={messageKey} inverted windowSize={9}
    viewabilityConfig={visibility} onViewableItemsChanged={viewChanged}
    maintainVisibleContentPosition={anchor} keyboardShouldPersistTaps="handled"
    ListFooterComponent={<ChatTaskReports reports={reports.get(null)} />}
    ListEmptyComponent={loading && !delivery && !thinking ? <View><Skeleton label="Loading chat…" layout="messages" /></View> : undefined}
    ListHeaderComponent={delivery ? <View className="gap-1 rounded-2xl border border-border bg-card p-4">
      <Text className="text-sm font-semibold text-foreground">From {delivery.senderName}</Text>
      <Text className="text-foreground">{delivery.text}</Text>
    </View> : thinking ? <Thinking label={retry} /> : undefined} />;
});

function Thinking({ label }: { label: string | undefined }) {
  return <Text testID="chat-thinking" accessibilityLiveRegion="polite" className="py-2 text-sm text-muted-foreground">{label ?? "Thinking…"}</Text>;
}

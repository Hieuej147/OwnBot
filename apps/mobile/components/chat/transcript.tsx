import { fromThreadMessageLike, type ThreadMessage, type ThreadRuntime } from "@assistant-ui/react-native";
import type { BotMailboxEntry } from "@ownbot/contracts";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AccessibilityInfo, FlatList, Text, View, type ListRenderItem, type ListViewToken } from "react-native";
import { createFramedStore } from "../../lib/chat/framed-store";
import { createViewport } from "../../lib/chat/viewport";
import { projectTranscript, sameList, type TranscriptRow } from "../../lib/chat/transcript-parts";
import type { SurfaceForm } from "../../lib/content/form-state";
import { MessageRow } from "./message-parts";

const sampleMessages = () => Array.from({ length: 500 }, (_, index) => fromThreadMessageLike({
  role: index % 2 ? "assistant" : "user",
  content: `Sample message ${index + 1}. A plain paragraph for measuring chat scrolling.`,
}, `sample-${index}`, { type: "complete", reason: "unknown" }));
const emptyMessages: ThreadMessage[] = [];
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

export const Transcript = memo(function Transcript({ thread, threadId, samples, delivery, readHead, readMessageId, readSeq, onVisibleSeq }: {
  thread: ThreadRuntime;
  threadId: string;
  samples: boolean;
  delivery: BotMailboxEntry | undefined;
  readHead: string | null | undefined;
  readMessageId: string | undefined;
  readSeq: number | undefined;
  onVisibleSeq: (seq: number | undefined) => void;
}) {
  const store = useMemo(() => createFramedStore(() => thread.getState().messages, thread.subscribe, scheduleFrame), [thread]);
  const messages = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const running = useSyncExternalStore(thread.subscribe, () => thread.getState().isRunning);
  const newest = messages.at(-1);
  const thinking = running && (newest?.role !== "assistant" || !newest.content.some((part) => part.type === "text" && part.text ||
    part.type === "tool-call" || part.type === "data"));
  const fixtures = useMemo(() => __DEV__ && samples ? sampleMessages() : emptyMessages, [samples]);
  const previous = useRef<ReadonlyMap<string, TranscriptRow>>(new Map());
  const data = useMemo(() => {
    const projected = projectTranscript(fixtures.length ? [...fixtures, ...messages] : messages);
    return projected.filter(({ message, surfaces, steps, attachments }) => message.role !== "system" &&
      (surfaces.length > 0 || steps.length > 0 || attachments.length > 0 ||
        message.content.some((part) => part.type === "text" && part.text))).map((row) => {
          const old = previous.current.get(row.message.id);
          return old?.message === row.message && sameList(old.steps, row.steps) && sameList(old.surfaces, row.surfaces)
            && sameList(old.attachments, row.attachments) ? old : row;
        }).reverse();
  }, [fixtures, messages]);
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
  const renderMessage = useCallback<ListRenderItem<TranscriptRow>>(({ item }) =>
    <MessageRow row={item} forms={forms} viewport={viewport} threadId={threadId} reduceMotion={reduceMotion} />,
  [forms, reduceMotion, threadId, viewport]);
  return <FlatList ref={list} className="flex-1" contentContainerClassName="px-4 py-3" testID="chat-transcript"
    data={data} renderItem={renderMessage} keyExtractor={messageKey} inverted windowSize={9}
    viewabilityConfig={visibility} onViewableItemsChanged={viewChanged}
    maintainVisibleContentPosition={anchor} keyboardShouldPersistTaps="handled"
    ListHeaderComponent={delivery ? <View className="gap-1 rounded-lg border border-border p-3">
      <Text className="text-sm font-semibold text-foreground">From {delivery.senderName}</Text>
      <Text className="text-foreground">{delivery.text}</Text>
    </View> : thinking ? Thinking : undefined} />;
});

function Thinking() {
  return <Text testID="chat-thinking" accessibilityLiveRegion="polite" className="py-2 text-sm text-muted-foreground">Thinking…</Text>;
}

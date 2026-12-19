import type { ThreadMessage, ThreadRuntime } from "@assistant-ui/react-native";
import type { BotMailboxEntry, ThreadHistoryResponse } from "@ownbot/contracts";
import { chatBranch, chatBranchHead, chatSiblingVersions, contextMarkersByMessage, providerRetryLabel, subscribeProviderRetry, taskReportsByMessage, type toThreadMessages } from "@ownbot/client-core";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AccessibilityInfo, FlatList, Text, View, type ListRenderItem, type ListViewToken } from "react-native";
import type { HostRequest } from "../../lib/api/host";
import { useWorkerWaitingNotice } from "../../lib/chat/use-worker-status";
import { Button } from "../shared/button";
import { ContextMarkers, ContextResetDivider, useEarlierMessages } from "./chat-context-timeline";
import { createFramedStore } from "../../lib/chat/framed-store";
import { createViewport } from "../../lib/chat/viewport";
import { awaitingOutput, projectTranscript, sameList, type TranscriptRow } from "../../lib/chat/transcript-parts";
import type { SurfaceForm } from "../../lib/content/form-state";
import { MessageRow } from "./message-parts";
import { Skeleton } from "../shared/skeleton";
import { ChatTaskReports } from "../tasks/chat-task-card";

const anchor = { minIndexForVisible: 0, autoscrollToTopThreshold: 80 };
const visibility = { viewAreaCoveragePercentThreshold: 1 };
type TimelineRow = TranscriptRow | { divider: true };
const divider: TimelineRow = { divider: true };
const messageKey = (row: TimelineRow) => "divider" in row ? "context-divider" : row.message.id;
const scheduleFrame = (flush: () => void) => {
  const frame = requestAnimationFrame(flush);
  return () => cancelAnimationFrame(frame);
};

function lastUserMessage(messages: readonly ThreadMessage[]) {
  for (let index = messages.length - 1; index >= 0; index--) if (messages[index]!.role === "user") return messages[index]!.id;
  return undefined;
}

export const Transcript = memo(function Transcript({ thread, threadId, delivery, loading, history, repository, readHead, readMessageId, readSeq, onVisibleSeq,
  request, foreground, targetMessage, branchSelection, onSelectVersion }: {
  thread: ThreadRuntime;
  threadId: string;
  delivery: BotMailboxEntry | undefined;
  loading: boolean;
  history: ThreadHistoryResponse | undefined;
  repository: ReturnType<typeof toThreadMessages> | undefined;
  request: HostRequest;
  foreground: AbortSignal | undefined;
  targetMessage: string | undefined;
  branchSelection: string | undefined;
  onSelectVersion: (id: string) => void;
  readHead: string | null | undefined;
  readMessageId: string | undefined;
  readSeq: number | undefined;
  onVisibleSeq: (seq: number | undefined) => void;
}) {
  const store = useMemo(() => createFramedStore(() => thread.getState().messages, thread.subscribe, scheduleFrame), [thread]);
  const messages = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const running = useSyncExternalStore(thread.subscribe, () => thread.getState().isRunning);
  const retry = useSyncExternalStore(subscribeProviderRetry, () => running ? providerRetryLabel(threadId) : undefined);
  const beforeOutput = awaitingOutput(messages);
  const waitingNotice = useWorkerWaitingNotice(running && !retry && !delivery && beforeOutput &&
    messages.some(({ role }) => role === "user"), request, foreground);
  const thinking = running && (retry || beforeOutput);
  const versionEntries = repository?.messages;
  const versions = useMemo(() => chatSiblingVersions(versionEntries ?? []), [versionEntries]);
  const alternate = useMemo(() => !running && branchSelection && versionEntries
    ? chatBranch(versionEntries, chatBranchHead(versionEntries, branchSelection)) : undefined, [branchSelection, running, versionEntries]);
  const current = alternate ?? messages;
  // A link already opened in this context should stay here when the context is subsequently cleared.
  const [opened, setOpened] = useState<{ id: string; seq: number }>();
  const targetInCurrent = history?.messages.some(({ id }) => id === targetMessage);
  const resetSeq = history?.reset?.resetSeq ?? 0;
  if (targetMessage && opened?.id !== targetMessage && (targetInCurrent || history?.reset)) {
    setOpened({ id: targetMessage, seq: resetSeq });
  }
  const earlierTarget = targetInCurrent || (opened?.id === targetMessage && opened?.seq !== resetSeq)
    ? undefined : targetMessage;
  const earlier = useEarlierMessages(threadId, history?.reset, earlierTarget, request, foreground);
  const missingTarget = !!targetMessage && !!history && !targetInCurrent && !loading && !earlier.loading && !earlier.error &&
    (!history.reset || earlier.checked) && !earlier.foundTarget;
  const previous = useRef<ReadonlyMap<string, TranscriptRow>>(new Map());
  const project = useCallback((branch: readonly ThreadMessage[]) => projectTranscript(branch)
    .filter(({ message, surfaces, steps, attachments, plan, tasks }) => message.role !== "system" &&
      (plan || surfaces.length > 0 || steps.length > 0 || attachments.length > 0 || tasks.length > 0 ||
        message.content.some((part) => part.type === "text" && part.text))).map((row) => {
      const old = previous.current.get(row.message.id);
      return old?.message === row.message && sameList(old.steps, row.steps) && sameList(old.surfaces, row.surfaces)
        && sameList(old.attachments, row.attachments) && old.plan === row.plan
        && old.tasks.length === row.tasks.length && old.tasks.every((task, index) =>
          task.id === row.tasks[index]?.id && task.callId === row.tasks[index]?.callId) ? old : row;
    }), []);
  const currentRows = useMemo(() => project(current), [current, project]);
  const earlierRows = useMemo(() => project(earlier.messages), [earlier.messages, project]);
  const currentAnchors = useMemo(() => currentRows.map(({ message }) => message), [currentRows]);
  const earlierAnchors = useMemo(() => earlierRows.map(({ message }) => message), [earlierRows]);
  const reports = useMemo(() => taskReportsByMessage(history?.taskReports, currentAnchors, history?.messages), [currentAnchors, history]);
  const earlierReports = useMemo(() => taskReportsByMessage(earlier.history?.taskReports, earlierAnchors, earlier.history?.messages),
    [earlier.history, earlierAnchors]);
  const markers = useMemo(() => contextMarkersByMessage(history?.contextCompaction?.markers, currentAnchors, history?.messages ?? []),
    [currentAnchors, history]);
  const earlierMarkers = useMemo(() => contextMarkersByMessage(earlier.history?.contextCompaction?.markers,
    earlierAnchors, earlier.history?.messages ?? []), [earlier.history, earlierAnchors]);
  const hasDivider = !!history?.reset || markers.has(null) || reports.has(null);
  const data = useMemo(() => [...earlierRows, ...(hasDivider ? [divider] : []), ...currentRows].reverse(),
    [currentRows, earlierRows, hasDivider]);
  const latest = useRef(data);
  useLayoutEffect(() => {
    previous.current = new Map([...earlierRows, ...currentRows].map((row) => [row.message.id, row]));
    latest.current = data;
  }, [currentRows, data, earlierRows]);
  const list = useRef<FlatList<TimelineRow>>(null);
  const sent = lastUserMessage(messages);
  const lastSent = useRef(sent);
  useEffect(() => {
    // Sending shows the new message even when the reader had scrolled up.
    if (sent !== lastSent.current) list.current?.scrollToOffset({ offset: 0, animated: false });
    lastSent.current = sent;
  }, [sent]);
  const jump = branchSelection ?? targetMessage;
  const jumpIndex = jump ? data.findIndex((row) => !("divider" in row) && row.message.id === jump) : -1;
  const attempted = useRef<{ id: string; index: number; attempts: number; retry: boolean } | undefined>(undefined);
  if (jump !== attempted.current?.id || jumpIndex < 0) {
    attempted.current = jump && jumpIndex >= 0 ? { id: jump, index: jumpIndex, attempts: 0, retry: true } : undefined;
  } else if (attempted.current?.retry) {
    attempted.current.index = jumpIndex;
  }
  const scrollToTarget = useCallback(() => {
    const target = attempted.current;
    if (!target?.retry || target.attempts >= 4 || !list.current) return;
    target.attempts++;
    target.retry = false;
    list.current.scrollToIndex({ index: target.index, viewPosition: 0.5, animated: false });
  }, []);
  useEffect(() => {
    const frame = requestAnimationFrame(scrollToTarget);
    return () => cancelAnimationFrame(frame);
  }, [jump, jumpIndex, scrollToTarget]);
  const scrollFailed = useCallback(({ index, averageItemLength }: { index: number; averageItemLength: number }) => {
    const target = attempted.current;
    if (!target || target.index !== index) return;
    target.retry = true;
    list.current?.scrollToOffset({ offset: index * averageItemLength, animated: false });
  }, []);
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
    const newest = currentRows.at(-1);
    onVisibleSeq(imported && (!newest || visibleKeys.has(messageKey(newest))) ? readSeq : undefined);
  }, [currentRows, messages, onVisibleSeq, readHead, readMessageId, readSeq, visibleKeys]);
  const viewChanged = useCallback(({ viewableItems }: { viewableItems: ListViewToken[] }) => {
    setVisibleKeys(new Set(viewableItems.map(({ key }) => key)));
    scrollToTarget();
    const indices = viewableItems.flatMap(({ index }) => typeof index === "number" ? [index] : []);
    if (!indices.length) { viewport.update([]); return; }
    const neighbors = latest.current.slice(Math.max(0, Math.min(...indices) - 2), Math.max(...indices) + 3);
    viewport.update([...viewableItems.map(({ key }) => key), ...neighbors.map(messageKey)]);
  }, [scrollToTarget, viewport]);
  const earlierIds = useMemo(() => new Set(earlierAnchors.map(({ id }) => id)), [earlierAnchors]);
  const renderMessage = useCallback<ListRenderItem<TimelineRow>>(({ item }) => {
    if ("divider" in item) return <View>
      {history?.reset && <ContextResetDivider reset={history.reset} earlier={earlier} />}
      <ContextMarkers markers={markers.get(null)} />
      <ChatTaskReports reports={reports.get(null)} />
    </View>;
    const id = item.message.id;
    const isEarlier = earlierIds.has(id);
    const version = !isEarlier && !running && versions.get(id);
    return <View className={targetMessage === id ? "rounded-xl bg-muted px-1" : undefined}>
      <MessageRow row={item} historical={isEarlier || !!branchSelection} forms={forms} viewport={viewport} threadId={threadId} reduceMotion={reduceMotion} />
      {version && <View className="my-1 flex-row flex-wrap items-center gap-2">
        <Button label="Previous" accessibilityLabel="Previous version" testID={`version-previous-${id}`} secondary
          disabled={!version.previous} onPress={() => { if (version.previous) onSelectVersion(version.previous); }} />
        <Text accessibilityLiveRegion="polite" className="text-sm text-muted-foreground">{version.index} of {version.count}</Text>
        <Button label="Next" accessibilityLabel="Next version" testID={`version-next-${id}`} secondary
          disabled={!version.next} onPress={() => { if (version.next) onSelectVersion(version.next); }} />
      </View>}
      <ContextMarkers markers={(isEarlier ? earlierMarkers : markers).get(id)} />
      <ChatTaskReports reports={(isEarlier ? earlierReports : reports).get(id)} />
    </View>;
  }, [branchSelection, earlier, earlierIds, earlierMarkers, earlierReports, forms, history?.reset, markers, onSelectVersion, reduceMotion, reports, running, targetMessage, threadId, versions, viewport]);
  return <FlatList ref={list} className="flex-1" contentContainerClassName="px-4 py-3" testID="chat-transcript"
    data={data} renderItem={renderMessage} keyExtractor={messageKey} inverted windowSize={9}
    viewabilityConfig={visibility} onViewableItemsChanged={viewChanged} onScrollToIndexFailed={scrollFailed}
    onContentSizeChange={scrollToTarget} maintainVisibleContentPosition={anchor} keyboardShouldPersistTaps="handled"
    ListFooterComponent={<><ContextMarkers markers={earlierMarkers.get(null)} /><ChatTaskReports reports={earlierReports.get(null)} /></>}
    ListEmptyComponent={loading && !delivery && !thinking ? <View><Skeleton label="Loading chat…" layout="messages" /></View> : undefined}
    ListHeaderComponent={(delivery || thinking || missingTarget) ? <View>
      {missingTarget && <Text testID="search-message-unavailable" accessibilityLiveRegion="polite" className="py-2 text-sm text-muted-foreground">
        This message is unavailable in the loaded conversation.
      </Text>}
      {delivery && <View className="gap-1 rounded-2xl border border-border bg-card p-4">
        <Text className="text-sm font-semibold text-foreground">From {delivery.senderName}</Text>
        <Text className="text-foreground">{delivery.text}</Text>
      </View>}
      {thinking && <Thinking label={retry ?? waitingNotice} />}
    </View> : undefined} />;
});

function Thinking({ label }: { label: string | undefined }) {
  return <Text testID="chat-thinking" accessibilityLiveRegion="polite" className="py-2 text-sm text-muted-foreground">{label ?? "Thinking…"}</Text>;
}

import { useAgUiInterrupts } from "@assistant-ui/react-ag-ui";
import type { ThreadMessage, ThreadRuntime } from "@assistant-ui/react-native";
import type { BotMailboxEntry, ThreadHistoryResponse } from "@ownbot/contracts";
import {
  chatBranch, chatBranchHead, chatSiblingVersions, getRunCompletion, activeRunStartedAt, contextMarkersByMessage, createRunStatusClock,
  providerRetryLabel, runActivityParts, runStatus, subscribeProviderRetry, subscribeRunCompletion, taskReportsByMessage, type toThreadMessages,
  type AvatarMotionState,
} from "@ownbot/client-core";
import { memo, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore,
  type ComponentProps, type ReactNode, type Ref } from "react";
import { AccessibilityInfo, FlatList, Platform, View, type FlatListProps, type LayoutRectangle, type ListRenderItem, type ListViewToken } from "react-native";
import { Text } from "../shared/text";
import type { HostRequest } from "../../lib/api/host";
import { useReducedMotion } from "../../lib/avatar/use-reduced-motion";
import { createMessageJump } from "../../lib/chat/message-jump";
import { useWorkerWaitingNotice } from "../../lib/chat/use-worker-status";
import { Button } from "../shared/button";
import { ContextMarkers, ContextResetDivider, useEarlierMessages } from "./chat-context-timeline";
import { createFramedStore } from "../../lib/chat/framed-store";
import { createViewport } from "../../lib/chat/viewport";
import { projectTranscript, sameList, sameTranscriptParts, type TranscriptRow } from "../../lib/chat/transcript-parts";
import type { SurfaceForm } from "../../lib/content/form-state";
import { MessageRow } from "./message-parts";
import { RunErrorNotice, Thinking } from "./run-status-line";
import { ToolViewport, useToolVisibility } from "../../lib/chat/tool-visibility";
import { BotAvatar } from "../shared/bot-avatar";
import { Skeleton } from "../shared/skeleton";
import { ChatTaskReports } from "../tasks/chat-task-card";

const anchor = { minIndexForVisible: 0, autoscrollToTopThreshold: 80 };
const visibility = { viewAreaCoveragePercentThreshold: 1 };
type TimelineRow = TranscriptRow | { divider: true };
type CellProps = ComponentProps<NonNullable<FlatListProps<TimelineRow>["CellRendererComponent"]>>;
const divider: TimelineRow = { divider: true };
const messageKey = (row: TimelineRow) => "divider" in row ? "context-divider" : row.message.id;
const scheduleFrame = (flush: () => void) => {
  const frame = requestAnimationFrame(flush);
  return () => cancelAnimationFrame(frame);
};

export type TranscriptHandle = { releaseJump: () => void };

function lastUserMessage(messages: readonly ThreadMessage[]) {
  for (let index = messages.length - 1; index >= 0; index--) if (messages[index]!.role === "user") return messages[index]!.id;
  return undefined;
}

export const Transcript = memo(function Transcript({ thread, threadId, runId, delivery, loading, history, repository, readHead, readMessageId, readSeq, onVisibleSeq,
  request, foreground, targetMessage, branchSelection, onSelectVersion, onApproval, waitingApproval, stopped, stoppedFailure, taskFailure, bot, ref }: {
  thread: ThreadRuntime;
  /** The bot shown beside run status; undefined until the bot list loads. */
  bot?: ComponentProps<typeof BotAvatar>["bot"] | undefined;
  threadId: string;
  runId: string | undefined;
  delivery: BotMailboxEntry | undefined;
  loading: boolean;
  history: ThreadHistoryResponse | undefined;
  repository: ReturnType<typeof toThreadMessages> | undefined;
  request: HostRequest;
  foreground: AbortSignal | undefined;
  targetMessage: string | undefined;
  branchSelection: string | undefined;
  onSelectVersion: (id: string) => void;
  onApproval?: ((id: string) => void) | undefined;
  stopped?: string | undefined;
  /** What the stop notice's avatar shows: a rate limit or another failure. */
  stoppedFailure?: AvatarMotionState["failure"];
  taskFailure?: ReactNode;
  waitingApproval?: boolean | undefined;
  ref: Ref<TranscriptHandle>;
  readHead: string | null | undefined;
  readMessageId: string | undefined;
  readSeq: number | undefined;
  onVisibleSeq: (seq: number | undefined) => void;
}) {
  const interrupts = useAgUiInterrupts();
  const store = useMemo(() => createFramedStore(() => thread.getState().messages, thread.subscribe, scheduleFrame), [thread]);
  const messages = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const running = useSyncExternalStore(thread.subscribe, () => thread.getState().isRunning);
  const retry = useSyncExternalStore(subscribeProviderRetry, () => running ? providerRetryLabel(threadId) : undefined);
  const waitingForInput = waitingApproval || interrupts.length > 0;
  const activity = useMemo(() => runActivityParts(messages, running, waitingForInput), [messages, running, waitingForInput]);
  const waitingNotice = useWorkerWaitingNotice(running && !retry && !delivery && !activity.hasParts && !activity.waiting &&
    messages.some(({ role }) => role === "user"), request, foreground);
  const [clock] = useState(createRunStatusClock);
  const { startedAt, streaming } = useSyncExternalStore(clock.subscribe, clock.getSnapshot);
  useLayoutEffect(() => () => clock.reset(), [clock]);
  const hostStartedAt = running ? activeRunStartedAt(history?.activeRun, runId) : undefined;
  useLayoutEffect(() => clock.update(running, threadId, activity.text, hostStartedAt), [activity.text, clock, hostStartedAt, running, threadId]);
  const { container, measure, register, toolInView } = useToolVisibility(activity.active?.toolCallId);
  const toolViewport = useMemo(() => ({ register, measure }), [register, measure]);
  const completed = useSyncExternalStore(subscribeRunCompletion, () => getRunCompletion(threadId));
  const source = history?.activeRun && history.activeRun.runId === runId ? history.activeRun.source : undefined;
  const showTaskFailure = !!taskFailure && !running && !completed?.playing;
  const failed = !!stopped || showTaskFailure;
  const status = failed || completed?.playing || (!completed && running && startedAt !== undefined) ? runStatus(activity, {
    retry, streaming, workerNotice: waitingNotice, toolInView,
    source: history?.routineThread ? "routine" : source,
    outcome: failed ? "failed" : completed ? "completed" : undefined,
  }) : undefined;
  const statusLabel = status?.label;
  const visibleStatus = status?.motion === "failed" ? undefined : status;
  useEffect(() => {
    if (Platform.OS === "ios" && statusLabel) AccessibilityInfo.announceForAccessibilityWithOptions(statusLabel, { queue: true });
  }, [statusLabel]);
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
  const project = useCallback((branch: readonly ThreadMessage[]) => projectTranscript(branch, threadId, interrupts)
    .filter(({ message, surfaces, parts, attachments, plan }) => message.role !== "system" &&
      (plan || surfaces.length > 0 || parts.length > 0 || attachments.length > 0)).map((row) => {
      const old = previous.current.get(row.message.id);
      return old?.message === row.message && sameTranscriptParts(old.parts, row.parts) && sameList(old.surfaces, row.surfaces) &&
        sameList(old.attachments, row.attachments) && old.plan === row.plan ? old : row;
    }), [threadId, interrupts]);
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
  const [jumpHold] = useState(createMessageJump);
  const jump = branchSelection ?? targetMessage;
  const indices = useMemo(() => new Map(data.map((row, index) => [messageKey(row), index])), [data]);
  const jumpMetrics = useRef({
    indices, cells: new Map<string, LayoutRectangle>(), offset: 0, viewport: 0, content: 0,
  });
  const frame = useRef<number | undefined>(undefined);
  const followJump = useCallback(() => {
    if (!jumpHold.holding() || frame.current !== undefined) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = undefined;
      const offset = jumpHold.offset(jumpMetrics.current);
      if (offset !== undefined) list.current?.scrollToOffset({ offset, animated: false });
    });
  }, [jumpHold]);
  useLayoutEffect(() => () => {
    if (frame.current !== undefined) cancelAnimationFrame(frame.current);
    frame.current = undefined;
  }, []);
  useImperativeHandle(ref, () => ({ releaseJump: jumpHold.release }), [jumpHold]);
  useLayoutEffect(() => {
    jumpMetrics.current.indices = indices;
    jumpHold.select(jump);
    followJump();
  }, [followJump, indices, jump, jumpHold]);
  const Cell = useMemo(() => function JumpCell({ cellKey, children, onFocusCapture, onLayout, style }: CellProps) {
    useLayoutEffect(() => () => { jumpMetrics.current.cells.delete(cellKey); }, [cellKey]);
    return <View {...{ style, onFocusCapture }} onLayout={(event) => {
      onLayout?.(event);
      jumpMetrics.current.cells.set(cellKey, event.nativeEvent.layout);
      followJump();
    }}>{children}</View>;
  }, [followJump]);
  const sent = lastUserMessage(messages);
  const lastSent = useRef(sent);
  useEffect(() => {
    // Sending shows the new message even when the reader had scrolled up.
    if (sent !== lastSent.current && !jumpHold.holding()) list.current?.scrollToOffset({ offset: 0, animated: false });
    lastSent.current = sent;
  }, [jumpHold, sent]);
  const reduceMotion = useReducedMotion();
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
    const indices = viewableItems.flatMap(({ index }) => typeof index === "number" ? [index] : []);
    if (!indices.length) { viewport.update([]); return; }
    const neighbors = latest.current.slice(Math.max(0, Math.min(...indices) - 2), Math.max(...indices) + 3);
    viewport.update([...viewableItems.map(({ key }) => key), ...neighbors.map(messageKey)]);
  }, [viewport]);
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
      <MessageRow row={item} historical={isEarlier || !!branchSelection} forms={forms} viewport={viewport} threadId={threadId} reduceMotion={reduceMotion} interrupts={interrupts} onApproval={onApproval} />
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
  }, [branchSelection, earlier, earlierIds, earlierMarkers, earlierReports, forms, history?.reset, interrupts, markers, onApproval, onSelectVersion, reduceMotion, reports, running, targetMessage, threadId, versions, viewport]);
  return <ToolViewport.Provider value={toolViewport}>
    <View ref={container} collapsable={false} className="flex-1">
      <FlatList ref={list} className="flex-1" contentContainerClassName="px-4 py-3" testID="chat-transcript"
        data={data} renderItem={renderMessage} keyExtractor={messageKey} CellRendererComponent={Cell} inverted windowSize={9}
        viewabilityConfig={visibility} onViewableItemsChanged={viewChanged}
        onLayout={({ nativeEvent }) => { jumpMetrics.current.viewport = nativeEvent.layout.height; followJump(); measure(); }}
        onContentSizeChange={(_width, height) => { jumpMetrics.current.content = height; followJump(); measure(); }}
        scrollEventThrottle={16} onScroll={({ nativeEvent }) => { jumpMetrics.current.offset = nativeEvent.contentOffset.y; followJump(); measure(); }}
        onScrollBeginDrag={jumpHold.release}
        maintainVisibleContentPosition={anchor} keyboardShouldPersistTaps="handled"
        ListFooterComponent={<><ContextMarkers markers={earlierMarkers.get(null)} /><ChatTaskReports reports={earlierReports.get(null)} /></>}
        ListEmptyComponent={loading && !delivery && !running ? <View><Skeleton label="Loading chat…" layout="messages" /></View> : undefined}
        ListHeaderComponent={(delivery || visibleStatus || missingTarget || stopped || showTaskFailure) ? <View>
          {missingTarget && <Text testID="search-message-unavailable" accessibilityLiveRegion="polite" className="py-2 text-sm text-muted-foreground">
            This message is unavailable in the loaded conversation.
          </Text>}
          {delivery && <View className="gap-1 rounded-2xl border border-border bg-card p-4">
            <Text className="text-sm font-semibold text-foreground">From {delivery.senderName}</Text>
            <Text className="text-foreground">{delivery.text}</Text>
          </View>}
          {showTaskFailure ? taskFailure : stopped ? <RunErrorNotice bot={bot} message={stopped} failure={stoppedFailure} />
            : visibleStatus && <Thinking key={completed?.runId} bot={bot} status={visibleStatus} startedAt={startedAt} reduceMotion={reduceMotion} />}
        </View> : undefined} />
    </View>
  </ToolViewport.Provider>;
});

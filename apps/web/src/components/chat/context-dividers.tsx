import { ThreadPrimitive, useAuiState } from "@assistant-ui/react";
import { ReadonlyThreadProvider } from "@assistant-ui/core/react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation } from "react-router-dom";
import { taskReportsByMessage, toThreadMessages } from "@ownbot/client-core";
import type { ContextCompactionMarker, ThreadContextReset, ThreadHistoryResponse } from "@ownbot/contracts";
import { chatMessageTarget } from "../../app/routes";
import { EarlierChatHistoryContext, useChatHistory, useEarlierChatHistory } from "../../lib/threads/queries";
import { ThreadReactionsProvider } from "../reactions/thread-reactions";
import BotMailbox from "./bot-mailbox";
import { RoutineRows, routineRowsByMessage } from "./routine-events";
import { TurnStepsProvider } from "./tool-card";
import { ChatTaskReports } from "../tasks/chat-task-card";
import Message from "./message";

function Dividers({ markers }: { markers?: readonly ContextCompactionMarker[] }) {
  return markers?.map(({ seq }) => (
    <div key={seq} role="separator" aria-label="Context compacted" className="my-4 flex items-center gap-3 text-xs text-muted-foreground">
      <span className="h-px flex-1 bg-border" />
      <span>Context compacted</span>
      <span className="h-px flex-1 bg-border" />
    </div>
  ));
}

function ChatMessage({ markers, routineRows, taskReports, threadId, target }: {
  markers: ReadonlyMap<string | null, ContextCompactionMarker[]>;
  routineRows: ReturnType<typeof routineRowsByMessage>;
  taskReports: ReturnType<typeof taskReportsByMessage>;
  threadId: string | undefined;
  target: string | undefined;
}) {
  const id = useAuiState((state) => state.message.id);
  const anchor = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (id === target) anchor.current?.scrollIntoView?.({ block: "center" });
  }, [id, target]);
  return <div ref={anchor} data-chat-message-id={id}>
    <Message />
    <Dividers markers={markers.get(id)} />
    <RoutineRows rows={routineRows.get(id)} threadId={threadId} />
    <ChatTaskReports reports={taskReports.get(id)} />
  </div>;
}

function TimelineMessages({ data, threadId, target }: {
  data: ThreadHistoryResponse | undefined; threadId: string | undefined; target: string | undefined;
}) {
  const messages = useAuiState((state) => state.thread.messages);
  const routineRows = useMemo(() => routineRowsByMessage(data?.routineEvents, messages, data?.messages), [data, messages]);
  const taskReports = useMemo(() => taskReportsByMessage(data?.taskReports, messages, data?.messages), [data, messages]);
  const markers = useMemo(() => {
    const grouped = new Map<string | null, ContextCompactionMarker[]>();
    if (!data?.contextCompaction?.markers.length) return grouped;
    const shown = new Set(messages.map(({ id }) => id));
    const parents = new Map(data.messages.map(({ id, parentId }) => [id, parentId]));
    for (const marker of data.contextCompaction.markers) {
      let anchor = marker.afterMessageId;
      // The UI merges tool results and reasoning into other messages. Follow their stored parents.
      while (anchor && !shown.has(anchor)) {
        anchor = parents.has(anchor) ? parents.get(anchor)! : messages.at(-1)?.id ?? null;
      }
      const list = grouped.get(anchor) ?? [];
      list.push(marker);
      grouped.set(anchor, list);
    }
    return grouped;
  }, [data, messages]);
  return <>
    <Dividers markers={markers.get(null)} />
    <RoutineRows rows={routineRows.get(null)} threadId={threadId} />
    <ChatTaskReports reports={taskReports.get(null)} />
    <ThreadPrimitive.Messages>{() => <ChatMessage markers={markers} routineRows={routineRows} taskReports={taskReports}
      threadId={threadId} target={target} />}</ThreadPrimitive.Messages>
  </>;
}

function EarlierMessages({ history, messageId, resetSeq, threadId }: {
  history: ThreadHistoryResponse; messageId: string | undefined; resetSeq: number; threadId: string;
}) {
  const messages = useMemo(() => {
    const { messages, headId } = toThreadMessages(history.messages, history.headId);
    const byId = new Map(messages.map((entry) => [entry.message.id, entry]));
    const branch = [];
    for (let id = headId; id;) {
      const entry = byId.get(id);
      if (!entry) break;
      branch.push(entry.message);
      id = entry.parentId;
    }
    return branch.reverse();
  }, [history]);
  return <ReadonlyThreadProvider messages={messages}>
    <EarlierChatHistoryContext.Provider value={history}>
      <ThreadReactionsProvider earlier={{ threadId, resetSeq, messageId, history }}>
        <TurnStepsProvider><TimelineMessages data={history} threadId={threadId} target={messageId} /></TurnStepsProvider>
        <BotMailbox />
      </ThreadReactionsProvider>
    </EarlierChatHistoryContext.Provider>
  </ReadonlyThreadProvider>;
}

function ResetDivider({ reset, threadId, earlierTarget }: {
  reset: ThreadContextReset; threadId: string; earlierTarget: string | undefined;
}) {
  const [show, setShow] = useState<boolean>();
  const query = useEarlierChatHistory(threadId, reset.resetSeq, earlierTarget, show ?? !!earlierTarget);
  const linked = !!earlierTarget && !!query.data?.messages.some(({ id }) => id === earlierTarget);
  const expanded = show ?? linked;
  return <>
    {expanded && (query.data
      ? <EarlierMessages history={query.data} messageId={earlierTarget} resetSeq={reset.resetSeq} threadId={threadId} />
      : query.isError ? <p role="alert" className="text-xs text-muted-foreground">Could not load earlier messages.</p>
        : <p role="status" className="text-xs text-muted-foreground">Loading earlier messages…</p>)}
    <div className="my-4 flex flex-wrap items-center justify-center gap-x-2 gap-y-1 text-xs text-muted-foreground" aria-label="Context cleared" role="group">
      <span>Context cleared</span>
      <time dateTime={reset.clearedAt}>{new Date(reset.clearedAt).toLocaleString()}</time>
      <button type="button" className="rounded-sm underline underline-offset-2 hover:text-foreground" aria-expanded={expanded}
        onClick={() => setShow(!expanded)}>{expanded ? "Hide earlier messages" : "Show earlier messages"}</button>
    </div>
  </>;
}

export default function ContextTimeline({ threadId }: { threadId: string | undefined }) {
  const { data } = useChatHistory(threadId);
  const location = useLocation();
  const target = chatMessageTarget(location.search);
  const targetInCurrent = !!target && data?.messages.some(({ id }) => id === target);
  const resetSeq = data?.reset?.resetSeq ?? 0;
  const linkKey = target && threadId ? `${threadId}:${location.key}` : undefined;
  const [openedLink, setOpenedLink] = useState<{ key: string; resetSeq: number }>();
  if (linkKey && openedLink?.key !== linkKey && (data?.reset || targetInCurrent)) {
    setOpenedLink({ key: linkKey, resetSeq });
  }
  const resetSinceOpening = openedLink && openedLink.key === linkKey && openedLink.resetSeq !== resetSeq;
  const earlierTarget = targetInCurrent || resetSinceOpening ? undefined : target;
  return <>
    {threadId && data?.reset && <ResetDivider key={`${threadId}:${data.reset.resetSeq}:${location.key}`}
      reset={data.reset} threadId={threadId} earlierTarget={earlierTarget} />}
    <TimelineMessages data={data} threadId={threadId} target={target} />
  </>;
}

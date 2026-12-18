import { useAgUiRuntime } from "@assistant-ui/react-ag-ui";
import { describeRunError, historyRepository, parseThreadHistoryResponse, requestStopRun, threadMessagesPath } from "@ownbot/client-core";
import type { Reaction, ThreadHistoryResponse, ThreadRecord } from "@ownbot/contracts";
import { uuid } from "expo";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ChangeFeed } from "../api/changes";
import { foregroundRequest, type HostRequest } from "../api/host";
import type { SavedChats } from "../saved/saved-chats";
import type { createMobileAttachmentDrafts } from "../files/chat-upload-store";
import type { ReactionMap } from "./reactions";
import { ThreadAgent } from "./thread-agent";
import { startThreadSync } from "./thread-sync";
import { unsentText } from "./unsent-message";

export function useThreadRuntime(thread: ThreadRecord, request: HostRequest, foreground: AbortSignal | undefined, {
  changes, saved, initial, attachmentDrafts,
}: { changes: ChangeFeed; saved: SavedChats; initial?: ThreadHistoryResponse; attachmentDrafts: ReturnType<typeof createMobileAttachmentDrafts> }) {
  const scope = useRef<AbortSignal | undefined>(undefined);
  const [synced, setSynced] = useState<AbortSignal>();
  const [historyVersion, setHistoryVersion] = useState(0);
  const [readView, setReadView] = useState<Pick<ThreadHistoryResponse, "readPosition" | "readTarget" | "mailbox" | "headId" | "queue">>();
  const [reportHistory, setReportHistory] = useState<Pick<ThreadHistoryResponse, "taskReports" | "messages">>();
  const savedUnread = useRef<boolean | undefined>(undefined);
  const [reactions, setReactions] = useState<ReactionMap>(new Map());
  const [runId, setRunId] = useState<string>();
  const [error, setError] = useState<ReturnType<typeof describeRunError>>();
  const stopRequest = useRef<AbortSignal | undefined>(undefined);
  const [stopping, setStopping] = useState(false);
  const checkUnsent = useRef(false);
  const sendFailed = useRef(false);
  const hasServerHistory = useRef(false);
  const importedSaved = useRef(false);
  const latestThread = useRef(thread);
  latestThread.current = thread;
  const [showingSaved, setShowingSaved] = useState(false);
  const [missing, setMissing] = useState(false);

  const [agent] = useState(() => new ThreadAgent(thread, async (path, init) => {
    const signal = scope.current;
    if (!signal || signal.aborted) throw new DOMException("Chat is in the background.", "AbortError");
    return foregroundRequest(request, signal)(path, init);
  }, uuid.v4, setRunId, undefined, (id, ids) => attachmentDrafts.sending(thread.id, id, ids),
  (id) => attachmentDrafts.admitted(thread.id, id), (id) => attachmentDrafts.missing(thread.id, id)));

  const ready = !!foreground && synced === foreground && !missing;
  const runtime = useAgUiRuntime({
    agent,
    isSendDisabled: !ready,
    showThinking: false,
    onError(err) {
      if (!scope.current?.aborted && scope.current && err.name !== "AbortError" && (err as Error & { code?: string }).code !== "cancelled") {
        setError(describeRunError(err.message));
      }
    },
  });

  useLayoutEffect(() => {
    if (!initial || hasServerHistory.current || importedSaved.current) return;
    importedSaved.current = true;
    runtime.thread.import(historyRepository(initial));
    if (initial.taskReports?.length) setReportHistory(initial);
    setShowingSaved(true);
  }, [initial, runtime]);

  useEffect(() => {
    if (!foreground || foreground.aborted) return;
    const closed = new AbortController();
    const signal = AbortSignal.any([foreground, closed.signal]);
    scope.current = signal;
    savedUnread.current = undefined;
    const scopedRequest = foregroundRequest(request, signal);
    const threadRuntime = runtime.thread;
    const busy = () => threadRuntime.getState().isRunning;
    let wasBusy = busy();

    const sync = startThreadSync({
      signal,
      busy,
      inspectWhileBusy: true,
      async load() {
        const response = await scopedRequest(threadMessagesPath(thread.id));
        if (response.status === 404 || response.status === 403) {
          if (signal.aborted) return;
          if (busy()) { sync.refresh(); return; }
          hasServerHistory.current = true;
          threadRuntime.import(historyRepository({ messages: [], headId: null }));
          void saved.removeChat(thread.id);
          setShowingSaved(false);
          setMissing(true);
          setReportHistory(undefined);
          setSynced(undefined);
          setError(undefined);
          return;
        }
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const history = parseThreadHistoryResponse(await response.json());
        if (signal.aborted) return;
        setReportHistory(history.taskReports?.length ? { taskReports: history.taskReports, messages: history.messages } : undefined);
        attachmentDrafts.reconcile(thread.id, [...history.messages, ...(history.queue ?? [])]);
        const view = { readPosition: history.readPosition, readTarget: history.readTarget, mailbox: history.mailbox, queue: history.queue };
        const unread = history.readPosition?.unread;
        if (unread !== undefined && unread !== savedUnread.current) {
          savedUnread.current = unread;
          void saved.updateUnread(thread.id, unread, foreground);
        }
        if (busy()) {
          setReadView((previous) => ({ ...view, headId: previous?.headId ?? null }));
          sync.refresh();
          return;
        }
        const unsent = checkUnsent.current ? unsentText(threadRuntime.getState().messages, history.messages) : undefined;
        checkUnsent.current = false;
        const repository = historyRepository(history);
        hasServerHistory.current = true;
        threadRuntime.import(repository);
        void saved.writeChat({ ...latestThread.current, unread: history.readPosition?.unread ?? latestThread.current.unread }, history);
        setShowingSaved(false);
        setMissing(false);
        setHistoryVersion((version) => version + 1);
        setReadView({ ...view, headId: repository.headId ?? null });
        setReactions(new Map(history.messages.map((message) => [message.id, message.reactions])));
        if (unsent !== undefined) {
          sendFailed.current = true;
          if (!threadRuntime.composer.getState().text) threadRuntime.composer.setText(unsent);
        }
        // A failed send leaves no trace on the host, so its error stays until the next send.
        if (!sendFailed.current) setError(history.lastRunError ? describeRunError(history.lastRunError.message) : undefined);
        agent.replay = history.activeRun ?? null;
        if (agent.replay) {
          // Typed as void, but it returns a promise that rejects after onError has already reported the failure.
          void Promise.resolve(threadRuntime.resumeRun({ parentId: repository.headId ?? null })).catch(() => undefined);
        }
        setSynced(foreground);
      },
      onLoadError: (err) => {
        setSynced(undefined);
        setError(describeRunError(err instanceof Error ? err.message : undefined));
      },
    });
    const unsubscribeChanges = changes.subscribe((change) => {
      if (change.topic === "ready" || (change.topic === "thread" && change.id === thread.id)) sync.changed();
      else if (change.topic === "safety") sync.refresh();
    });
    sync.refresh();

    const unsubscribe = threadRuntime.subscribe(() => {
      if (signal.aborted) return;
      const running = busy();
      const previous = wasBusy;
      wasBusy = running;
      if (running && !previous) {
        sendFailed.current = false;
        setError(undefined);
      }
      if (!running && previous) {
        setRunId(undefined);
        checkUnsent.current = !agent.completed;
        if (!agent.completed) setSynced(undefined);
        sync.settled(agent.completed);
      }
    });

    const disconnect = () => {
      unsubscribe();
      unsubscribeChanges();
      if (scope.current === signal) scope.current = undefined;
      if (busy()) {
        checkUnsent.current = true;
        agent.abortRun();
      }
      setRunId(undefined);
      stopRequest.current = undefined;
      setStopping(false);
    };
    signal.addEventListener("abort", disconnect, { once: true });
    return () => closed.abort();
  }, [agent, attachmentDrafts, changes, foreground, request, runtime, saved, thread.id]);

  async function stop() {
    const signal = scope.current;
    if (!runId || !signal || signal.aborted || stopRequest.current) return;
    stopRequest.current = signal;
    setStopping(true);
    try {
      await requestStopRun(thread.id, runId, foregroundRequest(request, signal));
    } catch (err) {
      if (!signal.aborted) setError(describeRunError(err instanceof Error ? err.message : undefined));
    } finally {
      if (stopRequest.current === signal) {
        stopRequest.current = undefined;
        setStopping(false);
      }
    }
  }

  function updateReactions(messageId: string, next: readonly Reaction[]) {
    setReactions((current) => new Map(current).set(messageId, next));
  }

  return { runtime, ready, historyVersion, readView: ready ? readView : undefined, reportHistory,
    reactions, updateReactions, error, showingSaved, missing, canStop: !!runId && !stopping, stop };
}

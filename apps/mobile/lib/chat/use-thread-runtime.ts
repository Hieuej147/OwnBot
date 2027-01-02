import { useAgUiRuntime } from "@assistant-ui/react-ag-ui";
import { clearLiveReasoning, describeRunError, historyRepository, requestStopRun } from "@ownbot/client-core";
import type { Reaction, ThreadHistoryResponse, ThreadRecord } from "@ownbot/contracts";
import { uuid } from "expo";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ChangeFeed } from "../api/changes";
import { foregroundRequest, type HostRequest } from "../api/host";
import { HostResponseError } from "../api/json";
import type { SavedChats } from "../saved/saved-chats";
import type { createMobileAttachmentDrafts } from "../files/chat-upload-store";
import type { ReactionMap } from "./reactions";
import { readChatHistory, saveChatHistory, type ChatHistorySnapshot } from "./chat-history";
import { chatReady, createHistoryImport } from "./history-state";
import { createLiveRunLog } from "./live-run";
import { sendAdmitted } from "./pending-send";
import { createRunTransport } from "./run-transport";
import { ThreadAgent } from "./thread-agent";
import { startThreadSync } from "./thread-sync";
import { unsentText } from "./unsent-message";

export function useThreadRuntime(thread: ThreadRecord, request: HostRequest, foreground: AbortSignal | undefined, {
  changes, saved, initial, attachmentDrafts,
}: { changes: ChangeFeed; saved: SavedChats; initial?: ThreadHistoryResponse; attachmentDrafts: ReturnType<typeof createMobileAttachmentDrafts> }) {
  const scope = useRef<AbortSignal | undefined>(undefined);
  const [loaded, setLoaded] = useState(false);
  const [historyVersion, setHistoryVersion] = useState(0);
  const [readView, setReadView] = useState<Pick<ThreadHistoryResponse, "readPosition" | "readTarget" | "mailbox" | "headId" | "queue">>();
  const [history, setHistory] = useState<ThreadHistoryResponse>();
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
  const importedHead = useRef<string | null>(null);
  const latestSnapshot = useRef(0);
  const needsHistory = useRef(false);
  const runningWhenPaused = useRef(false);
  const [importHistory] = useState(createHistoryImport);
  const savedHead = useRef<string | null | undefined>(undefined);
  const [liveRun] = useState(() => createLiveRunLog({
    peek: (id) => saved.peekRecord("run", id),
    write: (id, run) => void saved.writeRecord("run", id, run),
    remove: (id) => void saved.removeRecord("run", id),
  }, thread.id));
  const [transport] = useState(() => createRunTransport(request, thread.id, liveRun));
  const latestThread = useRef(thread);
  latestThread.current = thread;
  const [showingSaved, setShowingSaved] = useState(false);
  const [missing, setMissing] = useState(false);

  const [agent] = useState(() => {
    const created = new ThreadAgent(thread, async (path, init) => {
      const signal = scope.current;
      if (!signal || signal.aborted) throw new DOMException("Chat is in the background.", "AbortError");
      return foregroundRequest(request, signal)(path, init);
    }, uuid.v4, setRunId, undefined, (id, ids) => attachmentDrafts.sending(thread.id, id, ids),
    (id) => attachmentDrafts.admitted(thread.id, id), (id) => attachmentDrafts.missing(thread.id, id), transport);
    // A send cut off before the host answered is kept until the next history load resends it.
    created.sends = {
      cutOff: (runId, text) => void saved.writeRecord("send", thread.id, { runId, text }),
      answered: (runId) => { if (saved.peekRecord("send", thread.id)?.runId === runId) void saved.removeRecord("send", thread.id); },
    };
    return created;
  });

  const ready = chatReady(foreground, loaded, missing);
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
    importHistory(initial, () => {
      const repository = historyRepository(initial);
      runtime.thread.import(repository);
      importedHead.current = repository.headId ?? null;
    });
    savedHead.current = initial.headId;
    setHistory(initial);
    setShowingSaved(true);
  }, [importHistory, initial, runtime]);

  useEffect(() => () => {
    agent.abortRun();
    liveRun.flush();
    clearLiveReasoning(thread.id);
  }, [agent, liveRun, thread.id]);

  useLayoutEffect(() => {
    if (!foreground || foreground.aborted) return;
    const closed = new AbortController();
    const signal = AbortSignal.any([foreground, closed.signal]);
    scope.current = signal;
    transport.setForeground(signal);
    const threadRuntime = runtime.thread;
    const busy = () => threadRuntime.getState().isRunning;
    let wasBusy = busy();
    let prefetched: ChatHistorySnapshot | undefined;

    const sync = startThreadSync({
      signal,
      busy,
      inspectWhileBusy: true,
      async load() {
        let snapshot = prefetched;
        prefetched = undefined;
        const hasPrefetch = snapshot !== undefined;
        if (snapshot && snapshot.observedAt < latestSnapshot.current) return;
        try {
          snapshot ??= await readChatHistory(request, thread.id, signal);
        } catch (error) {
          if (!(error instanceof HostResponseError) || (error.status !== 404 && error.status !== 403)) throw error;
          if (signal.aborted) return;
          if (busy()) { sync.refresh(); return; }
          hasServerHistory.current = true;
          const empty = { messages: [], headId: null };
          importHistory(empty, () => threadRuntime.import(historyRepository(empty)), needsHistory.current);
          importedHead.current = null;
          void saved.removeChat(thread.id, signal);
          setShowingSaved(false);
          setMissing(true);
          setHistory(undefined);
          setLoaded(false);
          setError(undefined);
          return;
        }
        if (signal.aborted) return;
        latestSnapshot.current = snapshot.observedAt;
        const { history } = snapshot;
        setHistory(history);
        attachmentDrafts.reconcile(thread.id, [...history.messages, ...(history.queue ?? [])]);
        const view = { readPosition: history.readPosition, readTarget: history.readTarget, mailbox: history.mailbox, queue: history.queue };
        const unread = history.readPosition?.unread;
        if (unread !== undefined && unread !== savedUnread.current) {
          savedUnread.current = unread;
          void saved.updateUnread(thread.id, unread, foreground);
        }
        if (busy()) {
          if (history.activeRun) {
            // The host confirmed the run this reply follows: the chat on screen is live, not a saved copy, and its
            // actions open now rather than after the run, when the history import follows.
            setShowingSaved(false);
            setLoaded(true);
            liveRun.setHead(history.activeRun.runId, history.headId);
            // The saved copy is then the history the stored reply continues; the next start draws both.
            if (!hasPrefetch && !latestThread.current.archivedAt) void saveChatHistory(saved, latestThread.current, snapshot, signal);
          }
          setReadView((previous) => ({ ...view, headId: previous?.headId ?? null }));
          sync.refresh();
          return;
        }
        const pending = saved.peekRecord("send", thread.id);
        const admitted = pending !== undefined && sendAdmitted(history, pending.runId);
        if (admitted) void saved.removeRecord("send", thread.id);
        // A send cut off before the host answered goes again with its run id. If the host took it
        // after all, the resend follows that run. It waits while another run is playing.
        const resend = pending && !admitted && !history.activeRun ? pending : undefined;
        const unsent = checkUnsent.current && !resend ? unsentText(threadRuntime.getState().messages, history.messages) : undefined;
        checkUnsent.current = false;
        hasServerHistory.current = true;
        const imported = importHistory(history, () => {
          const repository = historyRepository(history);
          threadRuntime.import(repository);
          importedHead.current = repository.headId ?? null;
        }, unsent !== undefined || needsHistory.current);
        needsHistory.current = false;
        // Catch-up already saved the snapshot when it supplied it.
        if (imported && !hasPrefetch && !latestThread.current.archivedAt) {
          void saveChatHistory(saved, latestThread.current, snapshot, signal);
        }
        setShowingSaved(false);
        setMissing(false);
        if (imported) {
          clearLiveReasoning(thread.id);
          setHistoryVersion((version) => version + 1);
        }
        setReadView({ ...view, headId: importedHead.current });
        setReactions(new Map(history.messages.map((message) => [message.id, message.reactions])));
        if (unsent !== undefined) {
          sendFailed.current = true;
          if (!threadRuntime.composer.getState().text) threadRuntime.composer.setText(unsent);
        }
        // A failed send leaves no trace on the host, so its error stays until the next send.
        if (!sendFailed.current) setError(history.lastRunError ? describeRunError(history.lastRunError.message) : undefined);
        agent.replay = history.activeRun ?? null;
        const live = liveRun.peek();
        if (!history.activeRun) liveRun.drop();
        else {
          liveRun.setHead(history.activeRun.runId, history.headId);
          agent.replayFrames = live?.runId === history.activeRun.runId && live.startSeq === history.activeRun.startSeq ? live.frames : undefined;
        }
        if (resend) {
          agent.resendRunId = resend.runId;
          void Promise.resolve(threadRuntime.append({ role: "user", content: [{ type: "text", text: resend.text }] })).catch(() => undefined);
        } else if (agent.replay) {
          // The host already knows the run, so Stop works before the replay connects.
          setRunId(agent.replay.runId);
          // Typed as void, but it returns a promise that rejects after onError has already reported the failure.
          void Promise.resolve(threadRuntime.resumeRun({ parentId: importedHead.current })).catch(() => undefined);
        }
        setLoaded(true);
      },
      onLoadError: (err) => {
        setError(describeRunError(err instanceof Error ? err.message : undefined));
      },
    });
    const unsubscribeChanges = changes.subscribe((change) => {
      if (change.topic === "chat-sync-fallback" || (change.topic === "thread" && change.id === thread.id)) {
        prefetched = undefined;
        sync.changed();
      } else if (change.topic === "chat-catchup" && change.thread.id === thread.id) {
        prefetched = change.snapshot;
        sync.changed();
      } else if (change.topic === "safety" && !busy()) {
        // The live stream carries a running reply; the safety reload is for a chat without one.
        sync.refresh();
      }
    });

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
        needsHistory.current = !agent.completed;
        sync.settled(agent.completed);
      }
    });

    const disconnect = () => {
      liveRun.flush();
      unsubscribe();
      unsubscribeChanges();
      if (scope.current === signal) scope.current = undefined;
      runningWhenPaused.current = busy();
      stopRequest.current = undefined;
      setStopping(false);
    };
    signal.addEventListener("abort", disconnect, { once: true });
    const head = savedHead.current;
    savedHead.current = undefined;
    const live = head === undefined || hasServerHistory.current || busy() ? undefined : liveRun.peek();
    if (live && live.headId === head) {
      // The saved copy is the history this reply continues: draw both now, then follow the host from the stored cursor.
      agent.replay = { runId: live.runId, startSeq: live.startSeq };
      agent.replayFrames = live.frames;
      setRunId(live.runId);
      void Promise.resolve(threadRuntime.resumeRun({ parentId: importedHead.current })).catch(() => undefined);
    }
    if (runningWhenPaused.current && !busy()) {
      setRunId(undefined);
      checkUnsent.current = !agent.completed;
      needsHistory.current = !agent.completed;
      sync.refresh();
    } else if (!hasServerHistory.current || needsHistory.current) sync.refresh();
    return () => closed.abort();
  }, [agent, attachmentDrafts, changes, foreground, importHistory, liveRun, request, runtime.thread, saved, thread.id, transport]);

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

  function refreshContext() {
    changes.publish({ topic: "thread", id: thread.id });
  }

  // Read markers and the queue stay on screen while the app is away; ready gates only the actions.
  return { runtime, ready, historyVersion, readView: missing ? undefined : readView, history,
    refreshContext, reactions, updateReactions, error, showingSaved, missing, runId, canStop: !!runId && !stopping, stop };
}

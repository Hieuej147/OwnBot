import {
  type ExportedMessageRepository as ExportedMessageRepositoryType,
  type ThreadHistoryAdapter,
} from "@assistant-ui/core";
import { EventType, runHttpRequest, transformHttpEventStream, type BaseEvent } from "@ag-ui/client";
import type { QueryClient } from "@tanstack/react-query";
import { from, mergeMap, tap } from "rxjs";
import { A2UI_ACTIVITY, A2UI_PREVIEW_ACTIVITY, readA2uiActivity, readRichUiPreview } from "@ownbot/contracts";
import { clearProviderRetry, clearRunCompletion, noteProviderRetryFrame, noteRunCompletionFrame, releaseRunCompletion, createSnapshotNormalizer, foldResumeEvents, historyRepository, queryKeys } from "@ownbot/client-core";
import { loadHistory, resumeHistory, storeThreadHistory, type ThreadMessagesResponse } from "../lib/threads/history.js";
import { clearActiveRun, setActiveRun } from "../lib/chat/active-run.js";
import { clearLiveSteered, noteSteeredFrame } from "../lib/chat/live-steered.js";

export { historyRepository };

export function createHistoryAdapter({
  threadId,
  fetch,
  queryClient,
  onHistoryReload,
  onResumeError,
  onResumeStart,
  initialHistory,
}: {
  threadId: string;
  fetch?: typeof globalThis.fetch;
  queryClient?: QueryClient;
  initialHistory?: ThreadMessagesResponse;
  onHistoryReload?: (repository: ExportedMessageRepositoryType) => void | Promise<void>;
  onResumeError?: (error: Error, runId: string) => void;
  onResumeStart?: () => void;
}): ThreadHistoryAdapter & Required<Pick<ThreadHistoryAdapter, "resume">> {
  let activeRun: ThreadMessagesResponse["activeRun"] = initialHistory?.activeRun ?? null;
  let knownHistory: ThreadMessagesResponse["messages"] = initialHistory?.messages ?? [];

  async function fetchMessages(): Promise<ThreadMessagesResponse> {
    return loadHistory(threadId, fetch);
  }

  async function reloadFromServer(): Promise<ExportedMessageRepositoryType> {
    const data = storeThreadHistory(queryClient, threadId, await fetchMessages());
    return historyRepository(data);
  }

  return {
    scopeId: threadId,
    async load() {
      // Always ask the server whether a run is active; a warm message cache may predate it.
      const data = storeThreadHistory(queryClient, threadId, await fetchMessages());
      knownHistory = data.messages;
      activeRun = data.activeRun ?? null;
      return {
        ...historyRepository(data),
        ...(activeRun ? { unstable_resume: true } : {}),
      };
    },
    async *resume(options) {
      const run = activeRun;
      if (!run) return;
      onResumeStart?.();
      clearRunCompletion(threadId);
      setActiveRun(threadId, run.runId);
      try {
        yield* resume(run, options.abortSignal);
      } finally {
        clearProviderRetry(threadId, run.runId);
        releaseRunCompletion(threadId, run.runId);
        clearActiveRun(threadId, run.runId);
        clearLiveSteered(threadId, run.runId);
      }
    },
    async append() {
      // no-op: server persists on emit
    },
    async update() {
      // no-op: server is source of truth
    },
    async delete() {
      // no-op: server is source of truth
    },
  };

  async function* resume(run: NonNullable<typeof activeRun>, abortSignal: AbortSignal) {
    const response = await resumeHistory(threadId, run.startSeq, run.runId, abortSignal, fetch);
    if (!response.ok) {
      throw new Error(`Failed to resume run: ${response.status} ${response.statusText}`);
    }
    if (!response.body) throw new Error("The server returned an empty run stream.");
    const normalize = createSnapshotNormalizer(knownHistory);
    // Show the run as it streams: fold everything received so far each time new events arrive,
    // instead of waiting for the terminal event (a reload mid-run would otherwise show nothing).
    const events: BaseEvent[] = [];
    const previewIndices = new Map<string, number>();
    let received = 0;
    let done = false;
    let failure: unknown;
    let wake: (() => void) | undefined;
    const notify = () => { wake?.(); wake = undefined; };
    const subscription = transformHttpEventStream(runHttpRequest(async () => response))
      .pipe(
        tap((event) => {
          noteProviderRetryFrame(threadId, run.runId, event);
          if (!abortSignal.aborted) noteRunCompletionFrame(threadId, run.runId, event);
        }),
        mergeMap((event) => from(normalize(event))),
      )
      .subscribe({
        next: (event) => {
          if (event.type === EventType.ACTIVITY_SNAPSHOT && "activityType" in event && event.activityType === A2UI_ACTIVITY) {
            const surface = readA2uiActivity(event as Parameters<typeof readA2uiActivity>[0]);
            if (surface && "htmlPage" in surface && surface.mutationToolCallId &&
              knownHistory.some((message) => message.surfaces?.some(({ surfaceId }) => surfaceId === surface.surfaceId))) {
              void queryClient?.invalidateQueries({ queryKey: queryKeys.threadSurface(threadId, surface.surfaceId), exact: true });
              return;
            }
          }
          if ((event.type === EventType.ACTIVITY_SNAPSHOT || event.type === EventType.ACTIVITY_DELTA) && event.activityType === A2UI_PREVIEW_ACTIVITY) {
            const preview = readRichUiPreview(event);
            if (preview?.runId !== run.runId) return;
            const index = previewIndices.get(preview.surfaceId);
            if (index === undefined) {
              previewIndices.set(preview.surfaceId, events.length);
              events.push(event);
            } else events[index] = event;
            received++;
            notify();
            return;
          }
          if (noteSteeredFrame(threadId, run.runId, event) && queryClient) {
            void queryClient.invalidateQueries({ queryKey: queryKeys.threadMessages(threadId) });
          }
          events.push(event);
          received++;
          notify();
        },
        error: (error: unknown) => { failure = error; done = true; notify(); },
        complete: () => { done = true; notify(); },
      });
    let terminal: BaseEvent | undefined;
    let shown = 0;
    try {
      while (true) {
        if (received === shown && !done) await new Promise<void>((resolve) => { wake = resolve; });
        if (received > shown) {
          shown = received;
          terminal = events.find((event) => event.type === EventType.RUN_FINISHED || event.type === EventType.RUN_ERROR);
          if (!abortSignal.aborted && terminal?.type === EventType.RUN_ERROR && terminal.code !== "cancelled") {
            onResumeError?.(new Error(typeof terminal.message === "string" ? terminal.message : undefined), run.runId);
          }
          const result = foldResumeEvents(events);
          yield terminal || done ? result : { ...result, status: { type: "running" as const } };
          if (terminal) break;
        }
        if (failure !== undefined) throw failure;
        if (done && received === shown) break;
      }
    } finally {
      subscription.unsubscribe();
    }
    if (shown === 0) yield foldResumeEvents(events);
    if (terminal && !abortSignal.aborted) {
      const repository = await reloadFromServer();
      await onHistoryReload?.(repository);
    }
  }
}

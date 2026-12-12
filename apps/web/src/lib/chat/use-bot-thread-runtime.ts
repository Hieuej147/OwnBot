import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { clearLiveReasoning, queryKeys } from "@ownbot/client-core";
import { useAui, useAuiState, type AssistantRuntime } from "@assistant-ui/react";
import { useAgUiRuntime } from "@assistant-ui/react-ag-ui";
import { useQueryClient } from "@tanstack/react-query";
import type { A2uiSurface } from "@ownbot/contracts";
import { computerStatusKey } from "../panel/computer-queries";
import { useChatHistory } from "../threads/queries";
import { createHistoryAdapter, historyRepository } from "../../runtime/history-adapter";
import { getActiveRun } from "./active-run";
import { clearLiveSteered } from "./live-steered";
import { createBotAgent } from "./bot-agent";
import type { RunErrorStore } from "./run-errors";
import { createChatVoice } from "../voice/chat-voice";
import type { VoiceWorkspace } from "../voice/workspace";
import { useVoiceStatus } from "../voice/queries";

/** Each thread has its own agent and history adapter inside the thread-list item scope. */
export function createBotThreadRuntimeHook(
  botId: string,
  runErrors: RunErrorStore,
  voiceWorkspace: VoiceWorkspace,
): () => AssistantRuntime {
  return function useBotThreadRuntime() {
    const aui = useAui();
    const queryClient = useQueryClient();
    const auiRef = useRef(aui);
    auiRef.current = aui;
    const runtimeRef = useRef<AssistantRuntime | null>(null);
    const serverThreadId = useRef<string | undefined>(aui.threadListItem().getState().remoteId);
    useEffect(() => () => {
      clearLiveReasoning(serverThreadId.current);
      clearLiveSteered(serverThreadId.current);
    }, []);
    const threadKey = useState(() => aui.threadListItem().getState().id)[0];
    const voiceEnabled = useVoiceStatus().data?.enabled === true;
    const voice = useState(() => createChatVoice(
      () => ({ botId, threadId: auiRef.current.threadListItem().getState().remoteId }),
      () => voiceWorkspace.inCall,
    ))[0];
    const reportRunError = useCallback((error: Error, runId?: string) => runErrors.report(threadKey, error, runId), [runErrors, threadKey]);
    const clearRunError = useCallback(() => runErrors.clear(threadKey), [runErrors, threadKey]);
    const remoteId = useAuiState((state) => state.threadListItem.remoteId);
    const selected = useAuiState((state) => state.threads.mainThreadId === state.threadListItem.id);
    useLayoutEffect(() => {
      if (!selected || !voiceEnabled) return;
      const unregister = voiceWorkspace.register(threadKey, voice);
      window.addEventListener("pagehide", voice.pause);
      return () => { voice.pause(); unregister(); window.removeEventListener("pagehide", voice.pause); };
    }, [selected, threadKey, voice, voiceEnabled]);
    const threadHistory = useChatHistory(selected ? remoteId : undefined, true);
    const observed = useRef<{ data: typeof threadHistory.data; updatedAt: number } | undefined>(undefined);
    const finishedRun = useRef<string | undefined>(undefined);
    const failedLiveRun = useRef<string | undefined>(undefined);

    const agent = useState(() =>
      createBotAgent({
        botId,
        onRunStart: () => {
          failedLiveRun.current = undefined;
          clearRunError();
        },
        onRunFailure: (runId) => { failedLiveRun.current = runId; },
        resolveThreadId: async () => {
          const id = (await auiRef.current.threadListItem().initialize()).remoteId;
          serverThreadId.current = id;
          return id;
        },
        onRunEnd: async (threadId, runId, terminal) => {
          if (terminal) finishedRun.current = runId;
          void queryClient.invalidateQueries({ queryKey: computerStatusKey(botId) });
          void queryClient.invalidateQueries({ queryKey: queryKeys.computerActivity(botId) });
          try {
            if (getActiveRun(threadId)) return;
            const repository = await createHistoryAdapter({ threadId, queryClient }).load();
            if (!getActiveRun(threadId) && !repository.unstable_resume) runtimeRef.current?.thread.import(repository);
          } catch (error) {
            reportRunError(error instanceof Error ? error : new Error("Failed to refresh run history."));
          }
        },
        onSteered: (threadId) => { void queryClient.invalidateQueries({ queryKey: queryKeys.threadMessages(threadId) }); },
        onSurface(threadId, surface) {
          const queryKey = queryKeys.threadSurface(threadId, surface.surfaceId);
          if ("htmlPage" in surface) {
            if (surface.mutationToolCallId) void queryClient.invalidateQueries({ queryKey, exact: true });
            return;
          }
          void queryClient.cancelQueries({ queryKey, exact: true });
          queryClient.setQueryData<A2uiSurface>(queryKey, (current) => current && current.revision >= surface.revision ? current : surface);
        },
      }),
    )[0];

    const history = useState(() => {
      const threadId = aui.threadListItem().getState().remoteId;
      return threadId
        ? createHistoryAdapter({ threadId, queryClient, onResumeStart: clearRunError, onResumeError: reportRunError,
          onHistoryReload: (repository) => runtimeRef.current?.thread.import(repository) })
        : undefined;
    })[0];

    const runtime = useAgUiRuntime({
      agent,
      adapters: {
        ...(history ? { history } : {}),
        ...(voiceEnabled ? { dictation: voice.dictationAdapter, speech: voice.speechAdapter } : {}),
      },
      onError: (error) => reportRunError(error, failedLiveRun.current),
    });
    runtimeRef.current = runtime;
    const busy = useSyncExternalStore(runtime.thread.subscribe, () => {
      const state = runtime.thread.getState();
      return state.isLoading || state.isRunning;
    });

    useLayoutEffect(() => {
      const data = threadHistory.data;
      if (!selected || !remoteId || !data || busy || getActiveRun(remoteId)) return;
      // Never attempt the same snapshot twice. A later poll can retry a disconnected stream.
      if (data === observed.current?.data && threadHistory.dataUpdatedAt === observed.current.updatedAt) return;
      if (data.activeRun?.runId && data.activeRun.runId === finishedRun.current) return;
      const previousError = observed.current?.data?.lastRunError;
      const resetChanged = data.reset !== undefined && data.reset.resetSeq !== observed.current?.data?.reset?.resetSeq;
      observed.current = { data, updatedAt: threadHistory.dataUpdatedAt };
      if (resetChanged) {
        clearRunError();
        clearLiveReasoning(remoteId);
        clearLiveSteered(remoteId);
      }
      if (data.activeRun) {
        const repository = historyRepository(data);
        const adapter = createHistoryAdapter({
          threadId: remoteId, queryClient, initialHistory: data,
          onResumeStart: clearRunError, onResumeError: reportRunError,
          onHistoryReload: (stored) => runtime.thread.import(stored),
        });
        runtime.thread.import(repository);
        void Promise.resolve(runtime.thread.resumeRun({ parentId: repository.headId ?? null, stream: adapter.resume }))
          .catch(() => { /* The next history poll can reconnect after a transport error. */ });
      } else {
        if (data.lastRunError) reportRunError(new Error(data.lastRunError.message), data.lastRunError.runId);
        else if (previousError) runErrors.clear(threadKey, previousError.runId);
        const currentHead = runtime.thread.getState().messages.at(-1)?.id ?? null;
        if ((data.headId !== null || data.lastRunError || resetChanged) && data.headId !== currentHead) {
          const repository = historyRepository(data);
          if ((repository.headId ?? null) !== currentHead) runtime.thread.import(repository);
        }
      }
    }, [threadHistory.data, threadHistory.dataUpdatedAt, selected, remoteId, busy, runtime, queryClient, clearRunError, reportRunError, runErrors, threadKey]);
    return runtime;
  };
}

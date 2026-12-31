import { useMemo, useSyncExternalStore } from "react";
import { useAuiState } from "@assistant-ui/react";
import { useQuery } from "@tanstack/react-query";
import { activeRunStartedAt, providerRetryLabel, subscribeProviderRetry, workerWaitingNotice } from "@ownbot/client-core";
import type { RunActivitySource } from "@ownbot/contracts";
import { workerStatus } from "../../api/notifications";
import { useChatHistory } from "../threads/queries";
import { getActiveRun, subscribeActiveRuns } from "./active-run";
import { threadActivityParts } from "./thread-activity";

/**
 * What the open chat's run is doing: its parts, a provider retry, a wait for a worker, and where it
 * comes from, and when the host started it. The status line and the bot's avatars read the same
 * inputs, so they show one motion.
 */
export function useLiveRun(threadId: string | undefined, liveApproval: boolean) {
  const running = useAuiState((state) => state.thread.isRunning);
  const messages = useAuiState((state) => state.thread.messages);
  const activity = useMemo(() => threadActivityParts(messages, running, liveApproval), [messages, running, liveApproval]);
  const retry = useSyncExternalStore(subscribeProviderRetry, () => running ? providerRetryLabel(threadId) : undefined, () => undefined);
  const { data } = useChatHistory(threadId, false, true);
  const activeRun = useSyncExternalStore(subscribeActiveRuns, () => threadId ? getActiveRun(threadId) : undefined, () => undefined);
  const source: RunActivitySource | undefined = data?.routineThread ? "routine"
    : data?.activeRun && activeRun === data.activeRun.runId ? data.activeRun.source : undefined;
  const worker = useQuery({
    queryKey: ["worker-status"], queryFn: workerStatus, refetchInterval: 5_000, retry: false,
    enabled: running && !activity.hasParts && !activity.waiting && !retry,
  });
  const startedAt = running ? activeRunStartedAt(data?.activeRun, activeRun) : undefined;
  return { running, activity, retry, source, startedAt, workerNotice: running ? workerWaitingNotice(worker.data) : undefined };
}

import { useEffect, useMemo, useRef } from "react";
import { useAuiState } from "@assistant-ui/react";
import { liveRunState, runFailure, type AvatarMotionState, type RunMotionState } from "@ownbot/client-core";
import { useLiveRun } from "./live-run";
import { useRunError } from "./run-errors";

export interface RunActivity {
  /** The open chat; undefined for a new chat that has no thread yet. */
  threadId: string | undefined;
  /** The live run, the same state the status line shows; undefined while no run is open. */
  run: RunMotionState | undefined;
  /** The failure RunErrorNotice shows for the open chat, until dismissed or a new run began. */
  failure: AvatarMotionState["failure"];
  /** The current run is waiting for an approval or answer, including while its stream is open. */
  waitingApproval: boolean;
}

/**
 * What the open chat's run is doing, for the bot's avatars: the same run state as the status line,
 * the failure the chat shows, and whether it waits for an approval.
 * `onCompleted` is called when a run ends and its assistant message is complete (not failed, not
 * stopped, not waiting); `onAnswered` when the chat stops waiting for an approval because it was
 * answered (or a message was sent instead), not because another chat was opened.
 */
export function useRunActivity(threadId: string | undefined, onCompleted: () => void, onAnswered: () => void, liveApproval: boolean): RunActivity {
  const threadKey = useAuiState((state) => state.threadListItem.id);
  const { running, activity, retry, source, workerNotice } = useLiveRun(threadId, liveApproval);
  const lastStatus = useAuiState((state) => {
    const last = state.thread.messages.at(-1);
    return last?.role === "assistant" ? last.status?.type : undefined;
  });
  const waitingApproval = activity.waiting;
  const failure = runFailure(useRunError(threadKey)?.kind);

  // A run that just ended is judged by its message's final status, which may land in a later render.
  const wasRunning = useRef(false);
  const ended = useRef(false);
  const lastThread = useRef(threadKey);
  useEffect(() => {
    // Opening another chat ends the wait: its last message says nothing about the run just before.
    if (lastThread.current !== threadKey) ended.current = false;
    lastThread.current = threadKey;
    if (running) ended.current = false;
    else if (wasRunning.current) ended.current = true;
    wasRunning.current = running;
    if (running || !ended.current || lastStatus === undefined) return;
    ended.current = false;
    if (lastStatus === "complete") onCompleted();
  }, [running, lastStatus, threadKey, onCompleted]);

  const wasWaiting = useRef({ threadKey, waiting: waitingApproval });
  useEffect(() => {
    const before = wasWaiting.current;
    if (before.threadKey === threadKey && before.waiting && !waitingApproval) onAnswered();
    wasWaiting.current = { threadKey, waiting: waitingApproval };
  }, [threadKey, waitingApproval, onAnswered]);

  // One object per change of the run state, not per streamed token: the app frame stores it.
  const { queued, retry: retrying, hasParts, handoff } = liveRunState(activity, { retry, workerNotice, source });
  const run = useMemo<RunMotionState | undefined>(
    () => running ? { queued, waiting: waitingApproval, retry: retrying, hasParts, handoff, source } : undefined,
    [running, queued, waitingApproval, retrying, hasParts, handoff, source],
  );
  return { threadId, run, failure, waitingApproval };
}

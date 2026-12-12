import { useEffect, useRef } from "react";
import { useAuiState } from "@assistant-ui/react";
import type { RunErrorKind } from "@ownbot/client-core";
import type { RunPhase } from "../avatar/avatar-motion";
import { useRunError } from "./run-errors";
import { threadActivityParts } from "./thread-activity";

export interface RunActivity {
  phase: RunPhase;
  /** The failure RunErrorNotice shows for the open chat; null once dismissed or a new run began. */
  failure: RunErrorKind | null;
  /** The current run is waiting for an approval or answer, including while its stream is open. */
  waitingApproval: boolean;
}

/**
 * What the open chat's run is doing, for the avatar: `thinking` from the start of a run until
 * assistant text arrives, `streaming` after that, and whether it waits for an approval.
 * `onCompleted` is called when a run ends and its assistant message is complete (not failed, not
 * stopped, not waiting); `onAnswered` when the chat stops waiting for an approval because it was
 * answered (or a message was sent instead), not because another chat was opened.
 */
export function useRunActivity(onCompleted: () => void, onAnswered: () => void, liveApproval: boolean): RunActivity {
  const threadKey = useAuiState((state) => state.threadListItem.id);
  const running = useAuiState((state) => state.thread.isRunning);
  const hasText = useAuiState((state) => {
    const last = state.thread.messages.at(-1);
    return (
      last?.role === "assistant" && last.content.some((part) => part.type === "text" && part.text.trim() !== "")
    );
  });
  const lastStatus = useAuiState((state) => {
    const last = state.thread.messages.at(-1);
    return last?.role === "assistant" ? last.status?.type : undefined;
  });
  const awaitingInput = useAuiState((state) => threadActivityParts(state.thread.messages, state.thread.isRunning).waiting);
  const waitingApproval = awaitingInput || liveApproval;
  const failure = useRunError(threadKey)?.kind ?? null;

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

  return { phase: running ? (hasText ? "streaming" : "thinking") : "idle", failure, waitingApproval };
}

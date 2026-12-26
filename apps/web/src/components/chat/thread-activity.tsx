// Thinking adapted from OpenBot chat-transcript.tsx (MIT, Copyright (c) 2026 CopilotKit).
import { useSyncExternalStore } from "react";
import { providerRetryLabel, subscribeProviderRetry, workerWaitingNotice } from "@ownbot/client-core";
import { useAuiState } from "@assistant-ui/react";
import { useQuery } from "@tanstack/react-query";
import { workerStatus } from "../../api/notifications";
import { threadActivityParts } from "../../lib/chat/thread-activity";

export default function ThreadActivity({ waitingApproval, threadId }: {
  threadId?: string | undefined;
  waitingApproval?: boolean | undefined;
}) {
  const running = useAuiState((state) => state.thread.isRunning);
  const messages = useAuiState((state) => state.thread.messages);
  const retry = useSyncExternalStore(subscribeProviderRetry, () => running ? providerRetryLabel(threadId) : undefined, () => undefined);
  const { hasParts, waiting } = threadActivityParts(messages, running, waitingApproval);
  if (retry) return <p role="status" className="my-3 text-sm text-muted-foreground">{retry}</p>;
  if (!running || hasParts || waiting) return null;
  return <Thinking />;
}

function Thinking() {
  const status = useQuery({ queryKey: ["worker-status"], queryFn: workerStatus, refetchInterval: 5_000, retry: false });
  const notice = workerWaitingNotice(status.data);
  return <p role="status" className={`my-3 text-sm text-muted-foreground${notice ? "" : " tool-line-running"}`}>
    {notice ?? "Thinking"}
  </p>;
}

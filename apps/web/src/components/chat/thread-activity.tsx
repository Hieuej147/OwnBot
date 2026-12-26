// Thinking adapted from OpenBot chat-transcript.tsx (MIT, Copyright (c) 2026 CopilotKit).
import { useSyncExternalStore, type ReactNode } from "react";
import { providerRetryLabel, subscribeProviderRetry, workerWaitingNotice } from "@ownbot/client-core";
import { useAuiState } from "@assistant-ui/react";
import { useQuery } from "@tanstack/react-query";
import { workerStatus } from "../../api/notifications";
import { threadActivityParts } from "../../lib/chat/thread-activity";
import type { Bot } from "../../lib/bots/types";
import { Avatar } from "../bots/bot-avatar";

export default function ThreadActivity({ bot, waitingApproval, threadId }: {
  bot: Bot;
  threadId?: string | undefined;
  waitingApproval?: boolean | undefined;
}) {
  const running = useAuiState((state) => state.thread.isRunning);
  const messages = useAuiState((state) => state.thread.messages);
  const retry = useSyncExternalStore(subscribeProviderRetry, () => running ? providerRetryLabel(threadId) : undefined, () => undefined);
  const { hasParts, waiting } = threadActivityParts(messages, running, waitingApproval);
  if (retry) return <BotLine bot={bot}><span role="status">{retry}</span></BotLine>;
  if (!running || hasParts || waiting) return null;
  return <Thinking bot={bot} />;
}

/** The bot's avatar beside a line that stands in for its reply until the reply starts. */
function BotLine({ bot, children }: { bot: Bot; children: ReactNode }) {
  return <div className="my-3 flex items-center gap-2 text-sm text-muted-foreground">
    <Avatar bot={bot} size="sm" className="size-6" motion="thinking" />
    {children}
  </div>;
}

function Thinking({ bot }: { bot: Bot }) {
  const status = useQuery({ queryKey: ["worker-status"], queryFn: workerStatus, refetchInterval: 5_000, retry: false });
  const notice = workerWaitingNotice(status.data);
  return <BotLine bot={bot}>
    <span role="status" className={notice ? undefined : "tool-line-running"}>{notice ?? "Thinking"}</span>
  </BotLine>;
}

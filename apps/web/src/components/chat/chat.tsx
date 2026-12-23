import { AuiIf, ThreadPrimitive, useAuiState } from "@assistant-ui/react";
import { useMemo, useRef } from "react";
import { historyRepository } from "@ownbot/client-core";
import type { ThreadHistoryResponse } from "@ownbot/contracts";
import type { Bot } from "../../lib/bots/types";
import { STEERABLE_PROVIDERS } from "@ownbot/contracts";
import type { AvatarMotionId } from "../../lib/avatar/avatar-motion";
import { cn } from "../../lib/utils";
import { useChatHistory } from "../../lib/threads/queries";
import { useReadVisibleChat } from "../../lib/threads/read-state";
import { ThreadReactionsProvider } from "../reactions/thread-reactions";
import ChatSkeleton from "./chat-skeleton";
import Composer from "./composer";
import EmptyChat from "./empty-chat";
import ContextTimeline from "./context-dividers";
import RunErrorNotice from "./run-error-notice";
import { TurnAnchor } from "./turn-anchor";
import ThreadActivity from "./thread-activity";
import BotMailbox from "./bot-mailbox";
import AwaitingReplies from "./awaiting-replies";
import LiveSteered from "./live-steered";
import { TurnStepsProvider } from "./tool-card";
import WaitingForYou from "../approvals/waiting";
import SkillQuestionCard from "./skill-question-card";
import { SecretRequestCard } from "../approvals/secret-request-card";
import { useSecretRequests } from "../../lib/governance/vault-queries";
import { useApprovalInboxQuery } from "../../lib/governance/queries";
import { PageReplyContext, type SuggestPageReply } from "./page-reply";

const CONTENT_WIDTH = "mx-auto w-full max-w-3xl px-4 md:px-6";

function ReadMarker({ id, history }: { id: string; history: ThreadHistoryResponse | undefined }) {
  const head = useMemo(() => history ? historyRepository(history).headId ?? null : null, [history]);
  const target = history?.readTarget;
  const approvals = useApprovalInboxQuery().data;
  const secrets = useSecretRequests().requests;
  const fixedCardVisible = target?.kind === "interrupt" &&
    (approvals?.some((item) => item.live && item.interruptId === target.id) || secrets.some((item) => item.id === target.id));
  const messageId = target?.kind === "interrupt"
    ? history?.messages.find((message) => message.interrupts?.some((item) => item.id === target.id))?.id
    : target?.kind === "message" ? target.id : undefined;
  const anchorSelector = messageId !== undefined ? `[data-chat-message-id="${CSS.escape(messageId)}"]`
    : target?.kind === "delivery" ? `[data-chat-delivery-id="${target.id}"]` : undefined;
  const rendered = useAuiState(({ thread, threadListItem }) => {
    if (!history || threadListItem.remoteId !== id || thread.isLoading) return false;
    if (messageId !== undefined) return (target?.kind === "interrupt" || !!history.activeRun || !thread.isRunning)
      && thread.messages.some((message) => message.id === messageId);
    if (target?.kind === "interrupt" && !fixedCardVisible) return false;
    if (history.activeRun) return head === null || thread.messages.some((message) => message.id === head);
    return !thread.isRunning && (thread.messages.at(-1)?.id ?? null) === head;
  });
  const end = useReadVisibleChat(id, history?.readPosition, rendered, anchorSelector, !!fixedCardVisible);
  return <div ref={end} className="h-px" aria-hidden="true" />;
}

/** The open thread of the surrounding ChatWorkspace: its messages and the composer below. */
export default function Chat({ bot, motion, threadId, waitingApproval, groupChat, taskThread, readOnly, beforeComposer }: {
  bot: Bot;
  motion: AvatarMotionId;
  threadId: string | undefined;
  waitingApproval?: boolean | undefined;
  groupChat?: boolean;
  taskThread?: boolean;
  readOnly?: boolean;
  beforeComposer?: React.ReactNode;
}) {
  const { data, isFetchedAfterMount, isError } = useChatHistory(threadId, false, true);
  const secretRequests = useSecretRequests();
  const pageReply = useRef<SuggestPageReply | null>(null);
  const viewport = useRef<HTMLDivElement>(null);
  // The runtime shows an empty draft until it has fetched the thread. A message sent there is lost.
  const opening = useAuiState((state) => threadId !== undefined && state.threadListItem.remoteId !== threadId);
  const skillLearning = data?.skillLearning;
  const activityMotion = motion === "hatch" || motion === "waiting" || motion === "failed" || motion === "rate-limited"
    ? motion : undefined;
  return (
    <ThreadReactionsProvider><PageReplyContext.Provider value={pageReply}>
      <ThreadPrimitive.Root data-chat-drop className="flex min-h-0 flex-1 flex-col">
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {/* TurnAnchor lifts each question the person sends to the top; the viewport only
              scrolls to the end when a chat opens. */}
          <ThreadPrimitive.Viewport ref={viewport} autoScroll={false} scrollToBottomOnRunStart={false}
            className="@container/chat-pane min-h-0 flex-1 overflow-x-hidden overflow-y-auto">
            <div className={cn(CONTENT_WIDTH, "py-6")}>
              <AuiIf condition={({ thread }) => thread.isLoading && !thread.isRunning && thread.messages.length === 0}>
                <ChatSkeleton />
              </AuiIf>
              {opening && <ChatSkeleton />}
              {!taskThread && !opening && !data?.reset && <AuiIf condition={(state) => state.thread.isEmpty && !state.thread.isLoading}>
                <EmptyChat bot={bot} motion={motion} />
              </AuiIf>}
              <TurnStepsProvider bot={bot} motion={activityMotion} waitingApproval={waitingApproval}>
                <ContextTimeline threadId={threadId} />
                {threadId && skillLearning?.questions.map((question) => (
                  <SkillQuestionCard key={question.id} question={question} canSave={skillLearning.canSave} threadId={threadId} />
                ))}
                <LiveSteered />
                <BotMailbox />
                <ThreadActivity threadId={threadId} bot={bot} motion={activityMotion} waitingApproval={waitingApproval} />
              </TurnStepsProvider>
              {!taskThread && <RunErrorNotice />}
              {threadId && !taskThread && <ReadMarker key={threadId} id={threadId} history={isFetchedAfterMount && !isError ? data : undefined} />}
              <TurnAnchor viewport={viewport} threadId={threadId} />
            </div>
          </ThreadPrimitive.Viewport>
        </div>
        <div className={cn(CONTENT_WIDTH, "pb-4 md:pb-6")}>
          {/* A remote agent's ask_user waits on the same live interrupt as a CLI bot's question. */}
          {threadId && !readOnly && <WaitingForYou liveThreadId={threadId} botName={() => bot.name} />}
          {secretRequests.requests.filter((request) => request.threadId === threadId).map((request) => (
            <SecretRequestCard key={request.id} request={request} answer={secretRequests.answer} />
          ))}
          <AwaitingReplies />
          {beforeComposer}
          {!readOnly && <Composer opening={opening} busyMessageMode={bot.busyMessageMode} groupChat={groupChat}
            canSteer={bot.runtime.kind === "agui_remote" || (bot.runtime.provider !== null && STEERABLE_PROVIDERS.includes(bot.runtime.provider))} />}
        </div>
      </ThreadPrimitive.Root>
    </PageReplyContext.Provider></ThreadReactionsProvider>
  );
}

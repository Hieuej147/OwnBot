import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useAuiState } from "@assistant-ui/react";
import {
  addReaction,
  removeReaction,
  type Reaction,
} from "../../lib/threads/reactions";
import { queryKeys } from "@ownbot/client-core";
import { useChatHistory, type ThreadMessagesResponse } from "../../lib/threads/queries";
import { useOnRunFinished } from "../../lib/chat/use-run-finished";

interface ThreadReactions {
  /** The thread's server id; undefined for a new chat that has no message yet. */
  threadId: string | undefined;
  reactionsOf: (messageId: string) => readonly Reaction[];
  /** Adds the emoji, or removes it when the current user already reacted with it. */
  toggle: (messageId: string, emoji: string) => Promise<void>;
  isBusy: (messageId: string) => boolean;
}

const ThreadReactionsContext = createContext<ThreadReactions | null>(null);

const NO_REACTIONS: readonly Reaction[] = [];

/**
 * The reactions of the open thread. The server is the source of truth: they are loaded when a
 * thread opens, and a toggle replaces a message's reactions with what the server answers.
 */
export function ThreadReactionsProvider({ children, earlier }: {
  children: ReactNode;
  earlier?: { threadId: string; resetSeq: number; messageId: string | undefined; history: ThreadMessagesResponse };
}) {
  const activeThreadId = useAuiState((state) => state.threadListItem.remoteId);
  const threadId = earlier?.threadId ?? activeThreadId;
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [mutationFailed, setMutationFailed] = useState(false);
  useEffect(() => setMutationFailed(false), [threadId]);
  const messagesQuery = useChatHistory(earlier ? undefined : threadId);
  const messages = earlier?.history.messages ?? messagesQuery.data?.messages;
  useOnRunFinished(() => {
    if (threadId && !earlier) void queryClient.invalidateQueries({ queryKey: queryKeys.threadMessages(threadId) });
  });

  const value = useMemo<ThreadReactions>(
    () => ({
      threadId,
      reactionsOf: (messageId) =>
        messages?.find((message) => message.id === messageId)?.reactions ?? NO_REACTIONS,
      isBusy: (messageId) => busy.has(messageId),
      toggle: async (messageId, emoji) => {
        if (!threadId || busy.has(messageId)) return;
        const reacted =
          messages?.find((message) => message.id === messageId)
            ?.reactions.some((reaction) => reaction.emoji === emoji && reaction.reacted) ?? false;
        setBusy((current) => new Set(current).add(messageId));
        setMutationFailed(false);
        try {
          const next = await (reacted ? removeReaction : addReaction)(threadId, messageId, emoji);
          const key = earlier ? queryKeys.earlierThreadMessages(threadId, earlier.resetSeq, earlier.messageId) : queryKeys.threadMessages(threadId);
          queryClient.setQueryData<ThreadMessagesResponse>(key, (response) => {
            if (!response) return response;
            return {
              ...response,
              messages: response.messages.map((message) =>
                message.id === messageId ? { ...message, reactions: next } : message,
              ),
            };
          });
        } catch {
          setMutationFailed(true);
        } finally {
          setBusy((current) => {
            const rest = new Set(current);
            rest.delete(messageId);
            return rest;
          });
        }
      },
    }),
    [threadId, messages, busy, queryClient, earlier],
  );

  return (
    <ThreadReactionsContext.Provider value={value}>
      {(messagesQuery.isError || mutationFailed) && (
        <p role="alert" className="mb-2 text-sm font-medium">
          Could not load or update reactions.
        </p>
      )}
      {children}
    </ThreadReactionsContext.Provider>
  );
}

export function useThreadReactions(): ThreadReactions {
  const value = useContext(ThreadReactionsContext);
  if (!value) throw new Error("useThreadReactions must be used inside ThreadReactionsProvider");
  return value;
}

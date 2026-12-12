import { useAuiState } from "@assistant-ui/react";
import type { Reaction } from "../../api/reactions";
import { useThreadReactions } from "../../components/reactions/thread-reactions";

interface MessageReactions {
  reactions: readonly Reaction[];
  /** True while a toggle is in flight, the run is still writing, or the chat has no thread yet. */
  disabled: boolean;
}

/** The reactions of the message in scope, and whether they can be changed right now. */
export function useMessageReactions(): MessageReactions {
  const messageId = useAuiState((state) => state.message.id);
  // The server stores a message while a run is in progress; wait until it has settled.
  const threadRunning = useAuiState((state) => state.thread.isRunning);
  const { threadId, reactionsOf, isBusy } = useThreadReactions();
  return {
    reactions: reactionsOf(messageId),
    disabled: !threadId || threadRunning || isBusy(messageId),
  };
}

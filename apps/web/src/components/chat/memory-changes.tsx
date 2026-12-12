import { useAuiState } from "@assistant-ui/react";
import type { BotMemoryChange, MemoryChangeThreadEvent } from "@ownbot/contracts";
import { useMemo } from "react";
import { MEMORY_CHANGE_LABELS, memoryChangesByMessage, memoryChangesSummary } from "../../lib/chat/memory-changes";
import { useDisplayedChatHistory } from "../../lib/threads/queries";

/** "Memory changed" under the answer of a turn that changed the bot's memory; opens to the changes. */
export default function MemoryChanges() {
  const threadId = useAuiState((state) => state.threadListItem.remoteId);
  const messageId = useAuiState((state) => state.message.id);
  const history = useDisplayedChatHistory(threadId);
  const byMessage = useMemo(() => history && {
    automatic: memoryChangesByMessage(history),
    review: memoryChangesByMessage(history, "review"),
  }, [history]);
  return <>
    <ChangeDetails changes={byMessage?.automatic.get(messageId)} />
    <ChangeDetails changes={byMessage?.review.get(messageId)} origin="review" />
  </>;
}

function ChangeDetails({ changes, origin }: { changes?: BotMemoryChange[] | undefined; origin?: MemoryChangeThreadEvent["origin"] }) {
  if (!changes?.length) return null;
  return (
    <details className="text-xs text-muted-foreground" data-memory-changes>
      <summary className="cursor-pointer">{memoryChangesSummary(changes, origin)}</summary>
      <ul aria-label="Memory changes" className="mt-1 space-y-0.5 pl-4">
        {changes.map((change, index) => (
          <li key={`${change.memoryId}:${index}`}><span className="font-medium">{MEMORY_CHANGE_LABELS[change.action]}:</span> {change.text}</li>
        ))}
      </ul>
    </details>
  );
}

import { useAuiState } from "@assistant-ui/react";
import type { BotMailboxProgress } from "@ownbot/contracts";
import { useDisplayedChatHistory } from "../../lib/threads/queries";

const PROGRESS: Record<BotMailboxProgress, string> = {
  asked: "Queued", working: "Working", delivered: "Delivered", replied: "Replied", stopped: "Stopped", failed: "Recipient unavailable",
};

/** Delivery receipts stay outside the transcript until the recipient's run is admitted. */
export default function BotMailbox() {
  const threadId = useAuiState((state) => state.threadListItem.remoteId);
  const entries = useDisplayedChatHistory(threadId)?.mailbox;
  if (!entries?.length) return null;
  return (
    <details className="mt-3 rounded-lg border border-border px-3 py-2 text-sm">
      <summary className="cursor-pointer font-medium">Bot messages ({entries.length})</summary>
      <ul className="mt-2 space-y-2">
        {entries.map((entry) => (
          <li key={entry.deliveryId} className="border-t border-border pt-2">
            <p className="text-xs font-medium text-muted-foreground">
              {entry.direction === "outbound" ? "Sent" : `From ${entry.senderName}`}
              {entry.direction === "outbound" && entry.recipientName ? ` to ${entry.recipientName}` : ""}
              {" · "}{PROGRESS[entry.progress]}
            </p>
            <p className="break-words whitespace-pre-wrap">{entry.text}</p>
          </li>
        ))}
      </ul>
    </details>
  );
}

import { useLayoutEffect, useRef } from "react";
import type { BotMailboxEntry, BotMailboxProgress } from "@ownbot/contracts";

const PROGRESS: Record<BotMailboxProgress, string> = {
  asked: "Queued", working: "Working", delivered: "Delivered", replied: "Replied", stopped: "Stopped", failed: "Recipient unavailable",
};

/** A collapsible group of delivery receipts at one point in the transcript. */
export default function BotMailbox({ entries, unreadDelivery }: {
  entries: readonly BotMailboxEntry[];
  unreadDelivery: string | undefined;
}) {
  const details = useRef<HTMLDetailsElement>(null);
  const target = entries.find(({ deliveryId }) => deliveryId === unreadDelivery)?.deliveryId;
  useLayoutEffect(() => {
    if (target && details.current) details.current.open = true;
  }, [target]);
  return (
    <details ref={details} className="mt-3 rounded-lg border border-border px-3 py-2 text-sm">
      <summary className="cursor-pointer font-medium">Bot messages ({entries.length})</summary>
      <ul className="mt-2 space-y-2">
        {entries.map((entry) => (
          <li key={entry.deliveryId} data-chat-delivery-id={entry.deliveryId} className="border-t border-border pt-2">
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

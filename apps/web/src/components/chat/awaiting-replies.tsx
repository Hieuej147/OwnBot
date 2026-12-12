import { useAuiState } from "@assistant-ui/react";
import type { BotMailboxEntry, ThreadHistoryResponse } from "@ownbot/contracts";
import { useChatHistory } from "../../lib/threads/queries";

type RowState = "asked" | "working" | "replied" | "failed";

export interface AwaitingRow {
  id: string;
  recipientName: string;
  state: RowState;
  text: string;
}

const LABEL: Record<RowState, string> = {
  asked: "Waiting to start",
  working: "Working",
  replied: "Replied, waiting for the others",
  failed: "Could not take it",
};

/**
 * Shows outstanding requests and replies held while other recipients of the same send
 * are still working. A
 * request that failed stays until the person writes again.
 */
export function awaitingRows(history: Pick<ThreadHistoryResponse, "messages" | "mailbox">): AwaitingRow[] {
  const entries = history.mailbox ?? [];
  const lastPersonAt = history.messages.filter((message) => message.role === "user" && !message.botMessage).at(-1)?.createdAt;
  const held = new Set(entries.flatMap((entry) => (entry.direction === "inbound" && entry.status === "queued" && entry.replyToMessageId ? [entry.replyToMessageId] : [])));
  const rows: AwaitingRow[] = [];
  for (const entry of entries) {
    if (entry.direction !== "outbound" || !entry.expectsReply) continue;
    const state = rowState(entry, held, lastPersonAt);
    if (state) rows.push({ id: entry.deliveryId, recipientName: entry.recipientName, state, text: entry.text });
  }
  return rows.reverse();
}

function rowState(entry: BotMailboxEntry, held: ReadonlySet<string>, lastPersonAt: string | undefined): RowState | null {
  switch (entry.progress) {
    case "asked":
    case "working":
      return entry.progress;
    case "replied":
      return held.has(entry.deliveryId) ? "replied" : null;
    case "failed":
      return lastPersonAt === undefined || Date.parse(entry.createdAt) > Date.parse(lastPersonAt) ? "failed" : null;
    default:
      return null;
  }
}

/** The waiting block above the composer of a bot's chat. */
export default function AwaitingReplies() {
  const threadId = useAuiState((state) => state.threadListItem.remoteId);
  const history = useChatHistory(threadId);
  const rows = history.data ? awaitingRows(history.data) : [];
  if (rows.length === 0) return null;
  return (
    <section aria-label="Awaiting replies" className="mb-2 rounded-lg border border-border px-3 py-2 text-sm">
      <p className="text-xs font-medium text-muted-foreground">Waiting for {rows.length === 1 ? "a reply" : `${rows.length} replies`}</p>
      <ul className="mt-1 space-y-1">
        {rows.map((row) => (
          <li key={row.id} data-awaiting={row.state} className="flex min-w-0 items-baseline gap-2">
            <span className="shrink-0 font-medium">{row.recipientName}</span>
            <span className="shrink-0 text-xs text-muted-foreground">{LABEL[row.state]}</span>
            <span className="min-w-0 truncate text-xs text-muted-foreground">{row.text}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

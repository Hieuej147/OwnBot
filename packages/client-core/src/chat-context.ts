import type { ContextCompactionMarker, ThreadHistoryResponse } from "@ownbot/contracts";

type Context = NonNullable<ThreadHistoryResponse["contextCompaction"]>;

export function contextCompactionOptions(context: Pick<Context, "usage" | "supported" | "awaitingApproval">, busy: boolean) {
  const share = context.usage ? context.usage.usedTokens / context.usage.contextWindow : null;
  const lowUsage = share !== null && share < 0.2;
  return { share, lowUsage, canCompact: context.supported && !context.awaitingApproval && !busy && !lowUsage };
}

export function canClearChatContext(isMainChat: boolean, busy: boolean) {
  return isMainChat && !busy;
}

export function contextMarkersByMessage(
  markers: readonly ContextCompactionMarker[] | undefined,
  messages: readonly { id: string }[],
  stored: readonly { id: string; parentId: string | null }[],
) {
  const grouped = new Map<string | null, ContextCompactionMarker[]>();
  if (!markers?.length) return grouped;
  const shown = new Set(messages.map(({ id }) => id));
  const parents = new Map(stored.map(({ id, parentId }) => [id, parentId]));
  for (const marker of markers) {
    let anchor = marker.afterMessageId;
    // Fold stored tool and reasoning anchors onto their visible parent.
    const seen = new Set<string>();
    while (anchor && !shown.has(anchor)) {
      if (seen.has(anchor)) { anchor = null; break; }
      seen.add(anchor);
      anchor = parents.has(anchor) ? parents.get(anchor)! : messages.at(-1)?.id ?? null;
    }
    const list = grouped.get(anchor) ?? [];
    list.push(marker);
    grouped.set(anchor, list);
  }
  return grouped;
}

export const clearContextDescription = "The bot will start fresh on its next turn. Earlier messages will be hidden here. You can reveal them with Show earlier messages.";

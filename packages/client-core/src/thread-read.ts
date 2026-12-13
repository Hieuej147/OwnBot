import type { ThreadReadPosition } from "@ownbot/contracts";

export type ThreadReadVisit = {
  seen?: ThreadReadPosition;
  requested?: number;
  suppressed?: boolean;
};

export function threadReadObservation(
  visit: ThreadReadVisit,
  position: ThreadReadPosition | undefined,
  displayed: boolean,
): { visit: ThreadReadVisit; request?: number } {
  const previous = visit.seen;
  if (!position || (previous && (position.seq < previous.seq ||
    (position.seq === previous.seq && !previous.unread && position.unread)))) return { visit };

  const suppressed = visit.suppressed || (previous !== undefined && position.manualUnreadSeq > previous.manualUnreadSeq);
  const next = { ...visit, seen: position, suppressed };
  if (!displayed || suppressed || !position.unread || position.seq <= (visit.requested ?? 0)) return { visit: next };
  return { visit: { ...next, requested: position.seq }, request: position.seq };
}

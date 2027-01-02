import type { BotRunActivity } from "@ownbot/contracts";

const RECENT_MS = 60_000;

/** Derive the displayed activity and the time of its next expiration. */
export function recentBotActivity<T extends { activity: BotRunActivity }>(
  bots: T[] | undefined, receivedAt: number, observedFailures: ReadonlyMap<string, number>, now: number,
) {
  const failures = new Map<string, number>();
  let next = Infinity;
  const recent = (at: number) => {
    const expires = at + RECENT_MS;
    if (!(expires > now)) return false;
    next = Math.min(next, expires);
    return true;
  };
  const roster = bots?.map((bot) => {
    const { activity } = bot;
    let changed = false;
    const chats = activity.chats.map((chat) => {
      // Older hosts give us a failure kind without the finish time. Keep the first receipt time
      // for that run, even if a later snapshot repeats the same failure.
      // The host's finish time, but never later than receipt, so a client clock behind the host cannot stretch it.
      const reported = chat.failedAt ? Math.min(Date.parse(chat.failedAt), receivedAt) : Number.NaN;
      const seen = Number.isFinite(reported) ? reported : observedFailures.get(chat.runId) ?? receivedAt;
      if (chat.failure) failures.set(chat.runId, seen);
      const failure = chat.failure && recent(seen) ? chat.failure : null;
      const completedAt = chat.completedAt && recent(Date.parse(chat.completedAt)) ? chat.completedAt : null;
      if (failure === chat.failure && completedAt === chat.completedAt) return chat;
      changed = true;
      return { ...chat, failure, completedAt };
    });
    const lastFailure = activity.lastFailure && (chats.length
      ? chats.some((chat) => chat.failure === activity.lastFailure)
      : recent(receivedAt)) ? activity.lastFailure : null;
    return changed || lastFailure !== activity.lastFailure ? { ...bot, activity: { ...activity, chats, lastFailure } } : bot;
  });
  return { next, failures, roster: roster?.some((bot, index) => bot !== bots?.[index]) ? roster : bots };
}

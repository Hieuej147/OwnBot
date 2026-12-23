import { useEffect } from "react";
import { prewarmComputer } from "../../api/sandbox-screen";

/** A started computer stays up for the host's idle window (30 minutes by default), so asking again sooner adds nothing. */
export const PREWARM_INTERVAL_MS = 10 * 60_000;

/** Returns a function that asks for a warm computer at most once per bot within the interval. */
export function createComputerPrewarm(request: (botId: string) => Promise<void>, now: () => number = Date.now) {
  const lastSent = new Map<string, number>();
  return (botId: string) => {
    const time = now();
    const previous = lastSent.get(botId);
    if (previous !== undefined && time - previous < PREWARM_INTERVAL_MS) return;
    lastSent.set(botId, time);
    // Best effort: a failed warm-up only means the first reply starts the computer itself.
    void request(botId).catch(() => undefined);
  };
}

const prewarm = createComputerPrewarm(prewarmComputer);

/**
 * Asks the host to warm the bot's computer when its chat opens, so the first reply skips the cold start.
 * The host decides whether the bot needs one (CLI bots) and whether the person may use it.
 */
export function useComputerPrewarm(botId: string) {
  useEffect(() => {
    prewarm(botId);
  }, [botId]);
}

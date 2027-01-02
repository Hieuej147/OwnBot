import { recentBotActivity } from "@ownbot/client-core";
import type { BotRunActivity } from "@ownbot/contracts";
import { useEffect, useMemo, useRef, useState } from "react";

export function useRecentBotActivity<T extends { activity: BotRunActivity }>(bots: T[] | undefined, receivedAt: number) {
  const failures = useRef(new Map<string, number>());
  const [clock, setClock] = useState(Date.now);
  const snapshot = useMemo(() => recentBotActivity(bots, receivedAt, failures.current, Math.max(clock, Date.now())),
    [bots, clock, receivedAt]);
  useEffect(() => {
    failures.current = snapshot.failures;
    if (!Number.isFinite(snapshot.next)) return;
    const timer = setTimeout(() => setClock(Date.now()), Math.max(1, snapshot.next - Date.now()));
    return () => clearTimeout(timer);
  }, [snapshot]);
  return snapshot.roster;
}

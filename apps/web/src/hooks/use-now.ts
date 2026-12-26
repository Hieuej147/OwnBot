import { useEffect, useState } from "react";

const CLOCK_TICK_MS = 60_000;

/** The current time, refreshed every minute so "5m" in the list keeps moving. */
export function useNow(interval = CLOCK_TICK_MS): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), interval);
    return () => clearInterval(timer);
  }, [interval]);
  return now;
}

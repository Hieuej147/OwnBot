import { useEffect, useState } from "react";

const CLOCK_TICK_MS = 60_000;

/** The current time, refreshed every minute so "5m" in the list keeps moving. */
export function useNow(): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), CLOCK_TICK_MS);
    return () => clearInterval(timer);
  }, []);
  return now;
}

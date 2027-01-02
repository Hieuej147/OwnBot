import { createContext, useContext, useState } from "react";
import { fallbackInterval, FEED_STALE_MS } from "@ownbot/client-core";

export const ChangeFeedReady = createContext(false);

export function useFeedQueryOptions() {
  const ready = useContext(ChangeFeedReady);
  const [sample] = useState(Math.random);
  return {
    staleTime: FEED_STALE_MS,
    refetchInterval: fallbackInterval(ready, sample),
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  };
}

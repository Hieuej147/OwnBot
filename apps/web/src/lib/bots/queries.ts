import { useQuery } from "@tanstack/react-query";
import { FEED_STALE_MS, queryKeys } from "@ownbot/client-core";
import { listBots } from "../../api/bots";

/** The person's bots (not archived), the same cache the app frame keeps fresh. */
export function useBotList() {
  return useQuery({ queryKey: queryKeys.bots, queryFn: listBots, staleTime: FEED_STALE_MS, refetchOnReconnect: false });
}

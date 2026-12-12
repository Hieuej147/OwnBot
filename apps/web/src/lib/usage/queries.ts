import { useQuery } from "@tanstack/react-query";
import { queryKeys } from "@ownbot/client-core";
import type { UsageQuery, UsageResponse } from "@ownbot/contracts";
import { getUsage } from "../../api/usage";

export type UsageBotGroup = Extract<UsageResponse["groups"][number], { botId: string }>;
export type UsageDayGroup = Extract<UsageResponse["groups"][number], { day: string }>;

export function useUsage(range: Pick<UsageQuery, "from" | "to">, groupBy: UsageQuery["groupBy"], provider?: UsageQuery["provider"]) {
  const query: UsageQuery = { ...range, groupBy, ...(provider ? { provider } : {}) };
  return useQuery({
    queryKey: queryKeys.usage(query),
    queryFn: ({ signal }) => getUsage(query, signal),
  });
}

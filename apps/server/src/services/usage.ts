import type { UsageQuery, UsageResponse } from "@ownbot/contracts";
import { type Db, summarizeUsage } from "@ownbot/db";

export type UsageService = ReturnType<typeof createUsageService>;

export function createUsageService(db: Db) {
  return {
    async summarize(userId: string, query: UsageQuery): Promise<UsageResponse> {
      const summary = await summarizeUsage(db, { userId, ...query });
      return { ...query, timeZone: "UTC", ...summary };
    },
  };
}

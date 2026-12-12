import { sql } from "drizzle-orm";
import type { ProviderId } from "@ownbot/contracts";
import type { Db } from "../client.ts";
import { bots, type NewUsageRecord, usageRecords } from "../schema.ts";

export type UsageRecordInput = Omit<NewUsageRecord, "id" | "createdAt">;

export async function insertUsageRecord(db: Db, record: UsageRecordInput): Promise<void> {
  await db.insert(usageRecords).values(record);
}

export type UsageGroupBy = "day" | "bot";

export interface UsageTotals {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  /** Sum of the known costs; null when no call in the group has a cost. */
  costUsd: number | null;
  /** Calls whose provider reported no usage. */
  usageMissingCalls: number;
  /** Calls without a cost (no price configured, or usage missing): not in costUsd. */
  costUnknownCalls: number;
}

export interface UsageDayGroup extends UsageTotals {
  /** UTC calendar day, YYYY-MM-DD. */
  day: string;
}

export interface UsageBotGroup extends UsageTotals {
  botId: string;
  /** null when the bot no longer exists; archived bots keep their name. */
  botName: string | null;
  botArchived: boolean;
}

export interface UsageSummaryInput {
  userId: string;
  /** First UTC day, YYYY-MM-DD, inclusive. */
  from: string;
  /** Last UTC day, YYYY-MM-DD, inclusive. */
  to: string;
  provider?: ProviderId;
}

type UsageRow = {
  is_total: boolean;
  key: string | null;
  bot_name: string | null;
  bot_archived: boolean | null;
  calls: number;
  input_tokens: string;
  output_tokens: string;
  cost_usd: string | null;
  usage_missing_calls: number;
  cost_unknown_calls: number;
};

function totalsOf(row: UsageRow): UsageTotals {
  return {
    calls: row.calls,
    inputTokens: Number(row.input_tokens),
    outputTokens: Number(row.output_tokens),
    costUsd: row.cost_usd === null ? null : Number(row.cost_usd),
    usageMissingCalls: row.usage_missing_calls,
    costUnknownCalls: row.cost_unknown_calls,
  };
}

export interface UsageSummary {
  totals: UsageTotals;
  /** By day: oldest first. By bot: most calls first. Only groups with at least one call. */
  groups: Array<UsageDayGroup | UsageBotGroup>;
}

/**
 * The actor's usage between two UTC days (both inclusive), grouped by UTC day or by bot, plus the
 * totals. One statement (GROUPING SETS), so the groups and the totals read the same snapshot.
 */
export async function summarizeUsage(
  db: Db,
  input: UsageSummaryInput & { groupBy: UsageGroupBy },
): Promise<UsageSummary> {
  const day = sql`to_char((${usageRecords.createdAt} at time zone 'UTC')::date, 'YYYY-MM-DD')`;
  // The bot is joined on the actor too: bot_id is not a foreign key, so it alone proves nothing.
  const grouping =
    input.groupBy === "day"
      ? {
          key: day,
          // grouping() is 1 on the totals row, where this expression is not grouped.
          grouped: day,
          groupingSet: sql`(${day})`,
          botName: sql`null::text`,
          botArchived: sql`null::boolean`,
          join: sql``,
          order: sql`key`,
        }
      : {
          key: sql`${usageRecords.botId}::text`,
          grouped: sql`${usageRecords.botId}`,
          groupingSet: sql`(${usageRecords.botId}, ${bots.name}, ${bots.archivedAt})`,
          botName: sql`${bots.name}`,
          botArchived: sql`${bots.archivedAt} is not null`,
          join: sql`left join ${bots} on ${bots.id} = ${usageRecords.botId} and ${bots.userId} = ${usageRecords.userId}`,
          order: sql`calls desc, key`,
        };

  const rows = await db.execute<UsageRow>(sql`
    select
      grouping(${grouping.grouped}) = 1 as is_total,
      ${grouping.key} as key,
      ${grouping.botName} as bot_name,
      ${grouping.botArchived} as bot_archived,
      count(*)::int as calls,
      coalesce(sum(${usageRecords.inputTokens}), 0)::text as input_tokens,
      coalesce(sum(${usageRecords.outputTokens}), 0)::text as output_tokens,
      sum(${usageRecords.costUsd})::text as cost_usd,
      (count(*) filter (where ${usageRecords.usageMissing}))::int as usage_missing_calls,
      (count(*) filter (where ${usageRecords.costUsd} is null))::int as cost_unknown_calls
    from ${usageRecords}
    ${grouping.join}
    where ${usageRecords.userId} = ${input.userId}
      and ${usageRecords.createdAt} >= (${input.from}::date)::timestamp at time zone 'UTC'
      and ${usageRecords.createdAt} < (${input.to}::date + 1)::timestamp at time zone 'UTC'
      ${input.provider === undefined ? sql`` : sql`and ${usageRecords.provider} = ${input.provider} and ${usageRecords.source} = 'llm_call'`}
    group by grouping sets (${grouping.groupingSet}, ())
    order by is_total, ${grouping.order}
  `);

  // The empty grouping set yields the totals row even when no row matches.
  const total = rows.find((row) => row.is_total);
  if (!total) throw new Error("usage summary returned no totals row");
  const groups = rows
    .filter((row) => !row.is_total)
    .map((row) =>
      input.groupBy === "day"
        ? { day: row.key!, ...totalsOf(row) }
        : {
            botId: row.key!,
            botName: row.bot_name,
            botArchived: row.bot_archived === true,
            ...totalsOf(row),
          },
    );
  return { totals: totalsOf(total), groups };
}

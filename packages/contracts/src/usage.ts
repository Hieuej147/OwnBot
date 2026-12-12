import { z } from "zod";
import { ProviderIdSchema, type ProviderId } from "./providers.ts";

type UsageGroupBy = "day" | "bot";
export const USAGE_MAX_RANGE_DAYS = 366;
export const USAGE_DEFAULT_RANGE_DAYS = 30;

const DAY_MS = 86_400_000;
const GROUP_BY: readonly UsageGroupBy[] = ["day", "bot"];
const QUERY_KEYS = new Set(["from", "to", "groupBy", "provider"]);
// Days outside this range are rejected rather than handed to Postgres.
const MIN_DAY = "1970-01-01";
const MAX_DAY = "9999-12-31";

/** Milliseconds of a UTC calendar day written YYYY-MM-DD; undefined for anything else. */
function parseDay(raw: string): number | undefined {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw) || raw < MIN_DAY || raw > MAX_DAY) return undefined;
  const ms = Date.parse(`${raw}T00:00:00.000Z`);
  // Date.parse rolls 2026-02-30 over to March: a real day prints back unchanged.
  return Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== raw ? undefined : ms;
}

function formatDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export type UsageQuery = { from: string; to: string; groupBy: UsageGroupBy; provider?: ProviderId };

/**
 * from/to are UTC days, both inclusive. Without `to` it is today (UTC); without `from` the range is
 * the 30 days ending at `to`. Repeated or unknown parameters are rejected.
 */
function parseUsageQuery(queries: Record<string, string[]>, now: number): UsageQuery | undefined {
  if (Object.keys(queries).some((key) => !QUERY_KEYS.has(key))) return undefined;
  if (Object.values(queries).some((values) => values.length !== 1)) return undefined;
  const single = (key: string): string | undefined => queries[key]?.[0];

  const groupBy = single("groupBy") ?? "day";
  if (!GROUP_BY.includes(groupBy as UsageGroupBy)) return undefined;
  const rawProvider = single("provider");
  const provider = rawProvider === undefined ? undefined : ProviderIdSchema.safeParse(rawProvider).data;
  if (rawProvider !== undefined && provider === undefined) return undefined;

  const rawTo = single("to");
  const to = rawTo === undefined ? Math.floor(now / DAY_MS) * DAY_MS : parseDay(rawTo);
  if (to === undefined) return undefined;
  const rawFrom = single("from");
  const from = rawFrom === undefined ? to - (USAGE_DEFAULT_RANGE_DAYS - 1) * DAY_MS : parseDay(rawFrom);
  if (from === undefined || from > to || (to - from) / DAY_MS + 1 > USAGE_MAX_RANGE_DAYS) {
    return undefined;
  }
  return { from: formatDay(from), to: formatDay(to), groupBy: groupBy as UsageGroupBy, ...(provider ? { provider } : {}) };
}


export const UsageQuerySchema = z.record(z.array(z.string())).transform((queries, ctx) => {
  const result = parseUsageQuery(queries, Date.now());
  if (!result) { ctx.addIssue({ code: z.ZodIssueCode.custom, message: "invalid query" }); return z.NEVER; }
  return result;
});

export const UsageTotalsSchema = z.object({
  calls: z.number(), inputTokens: z.number(), outputTokens: z.number(), costUsd: z.number().nullable(),
  usageMissingCalls: z.number(), costUnknownCalls: z.number(),
});
export const UsageDayGroupSchema = UsageTotalsSchema.extend({ day: z.string() });
export const UsageBotGroupSchema = UsageTotalsSchema.extend({ botId: z.string(), botName: z.string().nullable(), botArchived: z.boolean() });
export const UsageResponseSchema = z.object({
  from: z.string(), to: z.string(), groupBy: z.enum(["day", "bot"]), timeZone: z.literal("UTC"),
  provider: ProviderIdSchema.optional(),
  totals: UsageTotalsSchema, groups: z.array(z.union([UsageDayGroupSchema, UsageBotGroupSchema])),
});
export type UsageResponse = z.infer<typeof UsageResponseSchema>;

import { and, eq, lt, sql } from "drizzle-orm";
import type { DbTransaction } from "../client.ts";
import { botHookRates, runs, scheduleFires, threads } from "../schema.ts";

/** Callers serialize all provider admissions with the same owner advisory lock. */
export async function reserveInboundQuota(tx: DbTransaction, input: { userId: string; botId: string; now: Date }): Promise<boolean> {
  await tx.delete(botHookRates).where(and(eq(botHookRates.userId, input.userId), lt(botHookRates.windowStart, new Date(input.now.getTime() - 120_000))));
  const window = new Date(Math.floor(input.now.getTime() / 60_000) * 60_000);
  const [user] = await tx.select({ n: sql<number>`coalesce(sum(${botHookRates.count}), 0)::int` }).from(botHookRates).where(and(eq(botHookRates.userId, input.userId), eq(botHookRates.windowStart, window)));
  const [bot] = await tx.select().from(botHookRates).where(and(eq(botHookRates.userId, input.userId), eq(botHookRates.botId, input.botId), eq(botHookRates.windowStart, window)));
  if (user!.n >= 60 || (bot?.count ?? 0) >= 30) return false;
  await tx.insert(botHookRates).values({ userId: input.userId, botId: input.botId, windowStart: window, count: 1 }).onConflictDoUpdate({ target: [botHookRates.botId, botHookRates.windowStart], set: { count: sql`${botHookRates.count} + 1` } });
  return true;
}

export async function countWaitingRoutine(tx: DbTransaction, userId: string, routineId: string): Promise<number> {
  const [row] = await tx.select({ n: sql<number>`count(*)::int` }).from(scheduleFires).where(and(eq(scheduleFires.userId, userId), eq(scheduleFires.scheduleId, routineId), eq(scheduleFires.kind, "webhook"), eq(scheduleFires.status, "pending"), sql`not exists (select 1 from ${runs} inner join ${threads} on ${threads.id} = ${runs.threadId} and ${threads.userId} = ${userId} where ${runs.threadId} = ${scheduleFires.runThreadId} and ${runs.id} = ${scheduleFires.runId} and ${runs.status} not in ('queued', 'leased'))`));
  return row!.n;
}

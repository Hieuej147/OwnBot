import { and, eq, inArray } from "drizzle-orm";
import type { RunScope } from "@ownbot/contracts";
import type { DbTransaction } from "../client.ts";
import { botHookDeliveries, botIntegrations, bots, runs, schedules, threads } from "../schema.ts";
import { botHookActorCondition } from "./host-access.ts";

/** Lock source before the thread, matching delivery's lock order. Continuations share taskId. */
export async function checkBotHookRunSource(tx: DbTransaction, scope: RunScope): Promise<boolean> {
  const [source] = await tx.select({ delivery: botHookDeliveries }).from(runs).innerJoin(threads, and(eq(threads.id, runs.threadId), eq(threads.userId, scope.userId)))
    .innerJoin(botHookDeliveries, and(eq(botHookDeliveries.userId, scope.userId), eq(botHookDeliveries.taskId, runs.taskId)))
    .where(and(eq(runs.threadId, scope.threadId), eq(runs.id, scope.runId)));
  if (!source) return true;
  const delivery = source.delivery;
  const [integration] = await tx.select().from(botIntegrations).where(eq(botIntegrations.id, delivery.integrationId)).for("share");
  if (!integration?.enabled || !integration.secretId || integration.revision !== delivery.revision) return false;
  const [bot] = await tx.select().from(bots).where(and(eq(bots.userId, integration.userId), eq(bots.id, integration.botId), botHookActorCondition(scope.userId))).for("share");
  if (!bot || bot.archivedAt) return false;
  const matches = await tx.select({ id: schedules.id }).from(schedules).where(and(eq(schedules.userId, scope.userId), eq(schedules.botId, integration.botId), inArray(schedules.id, delivery.routineIds), eq(schedules.enabled, true), integration.provider === "github" ? eq(schedules.githubEnabled, true) : eq(schedules.webhookEnabled, true))).orderBy(schedules.id).for("share");
  return matches.length === delivery.routineIds.length;
}

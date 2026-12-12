import { and, eq, inArray, isNull } from "drizzle-orm";
import type { RunScope } from "@ownbot/contracts";
import type { Db, DbTransaction } from "../client.ts";
import { botIntegrations, bots, messagingBindings, messagingInbound, messagingRunOrigins, schedules, threads } from "../schema.ts";

export async function getMessagingRunSource(db: Db | DbTransaction, scope: RunScope) {
  const [row] = await db.select({ inbound: messagingInbound }).from(messagingRunOrigins)
    .innerJoin(messagingInbound, and(eq(messagingInbound.id, messagingRunOrigins.inboundId), eq(messagingInbound.userId, scope.userId)))
    .where(and(eq(messagingRunOrigins.userId, scope.userId), eq(messagingRunOrigins.threadId, scope.threadId), eq(messagingRunOrigins.runId, scope.runId)));
  return row?.inbound;
}

/** Binding and integration revisions are held through claim or a memory write. */
export async function checkMessagingRunSource(tx: DbTransaction, scope: RunScope, source?: Awaited<ReturnType<typeof getMessagingRunSource>>): Promise<boolean> {
  source ??= await getMessagingRunSource(tx, scope);
  if (!source) return true;
  const [integration] = await tx.select().from(botIntegrations).where(and(eq(botIntegrations.userId, scope.userId), eq(botIntegrations.id, source.integrationId))).for("share");
  if (!integration?.enabled || !integration.secretId || integration.revision !== source.integrationRevision || integration.provider !== source.provider) return false;
  const [binding] = await tx.select().from(messagingBindings).where(and(eq(messagingBindings.userId, scope.userId), eq(messagingBindings.id, source.bindingId), eq(messagingBindings.integrationId, integration.id))).for("share");
  if (!binding?.enabled || binding.revision !== source.bindingRevision) return false;
  const [bot] = await tx.select().from(bots).where(and(eq(bots.userId, scope.userId), eq(bots.id, integration.botId))).for("share");
  if (!bot || bot.archivedAt) return false;
  if (source.routineIds.length) {
    const active = await tx.select({ id: schedules.id }).from(schedules).where(and(eq(schedules.userId, scope.userId), eq(schedules.botId, bot.id), inArray(schedules.id, source.routineIds), eq(schedules.enabled, true), eq(schedules.messageProvider, source.provider))).orderBy(schedules.id).for("share");
    if (active.length !== source.routineIds.length) return false;
  }
  const [thread] = await tx.select({ id: threads.id }).from(threads).where(and(eq(threads.userId, scope.userId), eq(threads.botId, bot.id), eq(threads.id, scope.threadId), isNull(threads.archivedAt)));
  return !!thread;
}

import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { DbTransaction } from "../client.ts";
import { cancelTaskContinuations } from "./task-continuations.ts";
import {
  apiKeys, botComputers, botConnectionGrants, botDeliveries, botIntegrations, botMcpServers, channelTasks, chatQueue, connectionConnectStates, connections,
  externalEffects, hostBotGrants, hostInvitations, hostMcpGrants, mcpMemberCredentials, messagingBindings, messagingDeliveries,
  policyRules, runInterrupts, runs, schedules, skillQuestions, tasks, threads,
} from "../schema.ts";
import { publishBotChanges } from "./host-access.ts";
import { pauseRoutines } from "./routine-pauses.ts";
import { cancelActorAutomationJobs, cancelBackgroundJob } from "./job-outbox.ts";
import { publishThreadChanges } from "./thread-changes.ts";
import { invalidateBotComputers } from "./bot-computers.ts";

/** Called with the deny row locked. History and general-purpose secrets survive local revocation. */
export async function cleanUpActorAccess(tx: DbTransaction, userId: string, actorId: string, email: string) {
  await pauseRoutines(tx, and(eq(schedules.userId, userId),
    or(eq(schedules.enabled, true), sql`${schedules.pauseReason} is distinct from 'access_revoked'`))!, actorId, "access_revoked");
  await tx.update(runs).set({ stopRequestedAt: sql`clock_timestamp()` }).where(and(
    inArray(runs.status, ["queued", "leased", "running"]), isNull(runs.stopRequestedAt),
    sql`exists (select 1 from ${threads} where ${threads.id} = ${runs.threadId} and ${threads.userId} = ${userId})`,
  ));
  const interrupts = await tx.update(runInterrupts).set({ status: "cancelled", resolvedAt: sql`clock_timestamp()` })
    .where(and(eq(runInterrupts.userId, userId), eq(runInterrupts.status, "pending")))
    .returning({ botId: runInterrupts.botId, threadId: runInterrupts.threadId });
  const questions = await tx.update(skillQuestions).set({ status: "dismissed" })
    .where(and(eq(skillQuestions.userId, userId), eq(skillQuestions.status, "pending"))).returning({ threadId: skillQuestions.threadId });
  await tx.update(externalEffects).set({ status: "denied", updatedAt: sql`clock_timestamp()` })
    .where(and(eq(externalEffects.userId, userId), inArray(externalEffects.status, ["intended", "approved"])));
  const queue = await tx.update(chatQueue).set({ status: "cancelled", runId: null, reason: null, updatedAt: sql`clock_timestamp()` })
    .where(and(eq(chatQueue.userId, userId), inArray(chatQueue.status, ["queued", "steering"]))).returning({ threadId: chatQueue.threadId });
  const endpoints = { sender: botDeliveries.senderBotId, recipient: botDeliveries.recipientBotId,
    sourceThreadId: botDeliveries.sourceThreadId, recipientThreadId: botDeliveries.recipientThreadId };
  const discarded = await tx.update(botDeliveries).set({ status: "discarded", discardReason: "cancelled" })
    .where(and(eq(botDeliveries.userId, userId), eq(botDeliveries.status, "queued"))).returning(endpoints);
  const interrupted = await tx.update(botDeliveries).set({ interruptedAt: sql`clock_timestamp()` })
    .where(and(eq(botDeliveries.userId, userId), eq(botDeliveries.status, "admitted"), isNull(botDeliveries.interruptedAt))).returning(endpoints);
  await publishBotChanges(tx, [
    ...interrupts.map(({ botId }) => botId),
    ...[...discarded, ...interrupted].flatMap(({ sender, recipient }) => [sender, recipient]),
  ]);
  await publishThreadChanges(tx, [
    ...[...interrupts, ...questions, ...queue].map(({ threadId }) => threadId),
    ...[...discarded, ...interrupted].flatMap(({ sourceThreadId, recipientThreadId }) => [sourceThreadId, recipientThreadId]),
  ]);
  await tx.update(channelTasks).set({ status: "discarded", discardReason: "stopped", resourceWaitStartedAt: null, updatedAt: sql`clock_timestamp()` })
    .where(and(eq(channelTasks.userId, userId), eq(channelTasks.status, "queued")));
  await tx.update(channelTasks).set({ status: "cancelled", pendingTransfer: null, settledAt: sql`clock_timestamp()`, updatedAt: sql`clock_timestamp()` })
    .where(and(eq(channelTasks.userId, userId), eq(channelTasks.status, "admitted")));
  await invalidateBotComputers(tx, eq(botComputers.userId, userId));
  await tx.delete(hostBotGrants).where(eq(hostBotGrants.userId, userId));
  await tx.delete(hostMcpGrants).where(eq(hostMcpGrants.userId, userId));
  await tx.delete(mcpMemberCredentials).where(eq(mcpMemberCredentials.userId, userId));
  await tx.delete(apiKeys).where(eq(apiKeys.userId, userId));
  await tx.delete(botMcpServers).where(eq(botMcpServers.userId, userId));
  await tx.delete(botConnectionGrants).where(eq(botConnectionGrants.userId, userId));
  await tx.delete(policyRules).where(and(eq(policyRules.userId, userId), eq(policyRules.effect, "allow")));
  await tx.update(botIntegrations).set({ enabled: false, secretId: null, revision: sql`${botIntegrations.revision} + 1` })
    .where(and(eq(botIntegrations.userId, userId), or(eq(botIntegrations.enabled, true), sql`${botIntegrations.secretId} is not null`)));
  await tx.update(messagingBindings).set({ enabled: false, revision: sql`${messagingBindings.revision} + 1` })
    .where(and(eq(messagingBindings.userId, userId), eq(messagingBindings.enabled, true)));
  await tx.delete(connectionConnectStates).where(eq(connectionConnectStates.userId, userId));
  await tx.update(connections).set({ status: "revoked", updatedAt: sql`clock_timestamp()`, revision: sql`${connections.revision} + 1` })
    .where(and(eq(connections.userId, userId), sql`${connections.status} <> 'revoked'`));
  await tx.update(hostInvitations).set({ revokedAt: sql`clock_timestamp()` })
    .where(and(or(eq(hostInvitations.createdBy, userId), eq(hostInvitations.email, email)),
      isNull(hostInvitations.acceptedAt), isNull(hostInvitations.revokedAt)));
  await cancelTaskContinuations(tx, eq(tasks.userId, userId));
  await cancelActorAutomationJobs(tx, userId);
  // An already-authorized send keeps its lease so it can record a known ACK or
  // be recovered as uncertain. Pending work can be cancelled immediately.
  const cancelled = await tx.update(messagingDeliveries).set({ status: "cancelled" })
    .where(and(eq(messagingDeliveries.userId, userId), eq(messagingDeliveries.status, "pending")))
    .returning({ deliveryId: messagingDeliveries.id });
  for (const { deliveryId } of cancelled) {
    await cancelBackgroundJob(tx, { name: "messaging.deliver", payload: { userId, deliveryId } });
  }
}

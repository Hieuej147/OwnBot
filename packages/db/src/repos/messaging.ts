import { lockActorAccess } from "./actor-access.ts";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { ExecutionIntentSchema, type MessagingBindingBody, type MessagingInbound, type MessagingProvider, type RunScope, type RunStatus } from "@ownbot/contracts";
import type { Db, DbTransaction } from "../client.ts";
import { botIntegrations, bots, messagingBindings, messagingConversations, messagingDeliveries, messagingInbound, messagingRunOrigins, messages, routineTasks, runs, scheduleFires, schedules, threads, users } from "../schema.ts";
import { insertAuditEvent } from "./audit.ts";
import { combinedInboundPrompt } from "./inbound-prompt.ts";
import { countWaitingRoutine, reserveInboundQuota } from "./inbound-limits.ts";
import { queueRoutineExecution, storeExecutionIntent } from "./execution-intents.ts";
import { stageBackgroundJob } from "./job-outbox.ts";

export async function findMessagingIntegration(db: Db, id: string, provider: MessagingProvider) {
  const [row] = await db.select().from(botIntegrations).where(and(eq(botIntegrations.id, id), eq(botIntegrations.provider, provider)));
  return row;
}

export async function listMessagingBindings(db: Db, userId: string, botId: string) {
  return db.select({ binding: messagingBindings, provider: botIntegrations.provider }).from(messagingBindings)
    .innerJoin(botIntegrations, and(eq(botIntegrations.id, messagingBindings.integrationId), eq(botIntegrations.userId, userId)))
    .where(and(eq(messagingBindings.userId, userId), eq(botIntegrations.botId, botId))).orderBy(messagingBindings.id);
}

export async function allowMessagingBinding(db: Db, input: MessagingBindingBody & { userId: string; botId: string }) {
  return db.transaction(async (tx) => {
    if (!await lockActorAccess(tx, input.userId)) return "not_configured" as const;
    await tx.select().from(users).where(eq(users.id, input.userId)).for("update");
    const [integration] = await tx.select().from(botIntegrations).where(and(eq(botIntegrations.userId, input.userId), eq(botIntegrations.botId, input.botId), eq(botIntegrations.provider, input.provider), eq(botIntegrations.enabled, true))).for("share");
    if (!integration?.secretId) return "not_configured" as const;
    const scope = and(eq(messagingBindings.userId, input.userId), eq(messagingBindings.integrationId, integration.id), eq(messagingBindings.workspaceId, input.workspaceId), eq(messagingBindings.channelId, input.channelId), eq(messagingBindings.senderId, input.senderId));
    const [old] = await tx.select().from(messagingBindings).where(scope).for("update");
    if (old?.enabled) return old.replyEnabled === input.replyEnabled ? old : "exists" as const;
    if (old) {
      const [row] = await tx.update(messagingBindings).set({ enabled: true, replyEnabled: input.replyEnabled, revision: old.revision + 1 }).where(scope).returning(); return row!;
    }
    const [row] = await tx.insert(messagingBindings).values({ userId: input.userId, integrationId: integration.id, workspaceId: input.workspaceId, channelId: input.channelId, senderId: input.senderId, replyEnabled: input.replyEnabled }).returning(); return row!;
  });
}

export async function revokeMessagingBinding(db: Db, input: { userId: string; botId: string; id: string }): Promise<boolean> {
  const rows = await db.update(messagingBindings).set({ enabled: false, revision: sql`${messagingBindings.revision} + 1` }).where(and(eq(messagingBindings.userId, input.userId), eq(messagingBindings.id, input.id), sql`${messagingBindings.integrationId} in (select id from ${botIntegrations} where ${botIntegrations.userId} = ${input.userId} and ${botIntegrations.botId} = ${input.botId})`)).returning();
  return rows.length > 0;
}

export async function acceptMessagingInbound(db: Db, input: { integrationId: string; userId: string; revision: number; message: MessagingInbound; now?: Date }): Promise<"accepted" | "replay" | "denied" | "rate_limit"> {
  return db.transaction(async (tx) => {
    if (!await lockActorAccess(tx, input.userId)) return "denied";
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`bot_hook:${input.userId}`}, 0))`);
    const [integration] = await tx.select().from(botIntegrations).where(and(eq(botIntegrations.userId, input.userId), eq(botIntegrations.id, input.integrationId), eq(botIntegrations.provider, input.message.provider))).for("share");
    if (!integration?.enabled || !integration.secretId || integration.revision !== input.revision) return "denied";
    const message = input.message;
    const [binding] = await tx.select().from(messagingBindings).where(and(eq(messagingBindings.userId, input.userId), eq(messagingBindings.integrationId, integration.id), eq(messagingBindings.workspaceId, message.workspaceId), eq(messagingBindings.channelId, message.channelId), eq(messagingBindings.senderId, message.senderId), eq(messagingBindings.enabled, true))).for("share");
    const audit = async (outcome: string, runId: string | null = null, threadId: string | null = null) => insertAuditEvent(tx, { userId: input.userId, botId: integration.botId, threadId, runId, toolCallId: null, initiatorKind: "person", eventType: "action.decided", action: "messaging.receive", intent: "write", target: { integrationId: integration.id, provider: message.provider, outcome }, decision: outcome === "accepted" ? "allow" : "deny", decisionSource: "user_request", ruleId: null, ruleLabel: null, carriedOut: outcome === "accepted", decidedEventId: null, errorName: null });
    if (!binding) { await audit("denied"); return "denied"; }
    const [bot] = await tx.select().from(bots).where(and(eq(bots.userId, input.userId), eq(bots.id, integration.botId))).for("share");
    if (!bot || bot.archivedAt) return "denied";
    const [duplicate] = await tx.select({ id: messagingInbound.id }).from(messagingInbound).where(and(eq(messagingInbound.userId, input.userId), eq(messagingInbound.integrationId, integration.id), eq(messagingInbound.integrationRevision, integration.revision), sql`(${messagingInbound.eventId} = ${message.eventId} or (${messagingInbound.workspaceId} = ${message.workspaceId} and ${messagingInbound.channelId} = ${message.channelId} and ${messagingInbound.messageId} = ${message.messageId}))`));
    if (duplicate) return "replay";
    const matches = await tx.select().from(schedules).where(and(eq(schedules.userId, input.userId), eq(schedules.botId, bot.id), eq(schedules.enabled, true), eq(schedules.messageProvider, message.provider))).orderBy(desc(schedules.updatedAt), asc(schedules.id)).limit(5).for("update");
    for (const routine of matches) if (await countWaitingRoutine(tx, input.userId, routine.id) >= 50) { await audit("rate_limit"); return "rate_limit"; }
    const [waiting] = await tx.select({ n: sql<number>`count(*)::int` }).from(messagingInbound).innerJoin(runs, and(eq(runs.threadId, messagingInbound.threadId), eq(runs.id, messagingInbound.runId))).where(and(eq(messagingInbound.userId, input.userId), eq(messagingInbound.bindingId, binding.id), inArray(runs.status, ["queued", "leased"])));
    if (waiting!.n >= 50) { await audit("rate_limit"); return "rate_limit"; }
    const [clock] = await tx.execute<{ now: Date }>(sql`select clock_timestamp() as now`);
    const now = input.now ?? new Date(clock!.now);
    if (!await reserveInboundQuota(tx, { userId: input.userId, botId: bot.id, now })) { await audit("rate_limit"); return "rate_limit"; }
    const [mapped] = await tx.select().from(messagingConversations).where(and(eq(messagingConversations.userId, input.userId), eq(messagingConversations.integrationId, integration.id), eq(messagingConversations.workspaceId, message.workspaceId), eq(messagingConversations.channelId, message.channelId), eq(messagingConversations.conversationId, message.conversationId), eq(messagingConversations.bindingId, binding.id)));
    let threadId = mapped?.threadId;
    if (!threadId) {
      const [thread] = await tx.insert(threads).values({ userId: input.userId, botId: bot.id }).returning(); threadId = thread!.id;
      await tx.insert(messagingConversations).values({ userId: input.userId, integrationId: integration.id, botId: bot.id, workspaceId: message.workspaceId, channelId: message.channelId, conversationId: message.conversationId, bindingId: binding.id, threadId });
    }
    const [thread] = await tx.select().from(threads).where(and(eq(threads.userId, input.userId), eq(threads.botId, bot.id), eq(threads.id, threadId))).for("update");
    if (!thread || thread.archivedAt) { await audit("denied"); return "denied"; }
    const runId = crypto.randomUUID();
    const scope = { userId: input.userId, threadId, runId };
    if (matches.length) {
      const first = matches[0]!;
      const pin = first.modelId && matches.every((row) => row.modelId === first.modelId && row.thinkingLevel === first.thinkingLevel) ? first : null;
      const [task] = await tx.insert(routineTasks).values({ userId: input.userId, botId: bot.id, threadId, prompt: combinedInboundPrompt(matches), modelId: pin?.modelId ?? bot.modelId, thinkingLevel: pin?.thinkingLevel ?? bot.thinkingLevel, untrustedPayload: { encoding: "utf8", data: message.text } }).returning();
      await tx.insert(runs).values({ id: runId, threadId, taskId: task!.id, initiator: "routine", status: "queued" });
      for (const routine of matches) {
        const scheduledFor = sql`date_trunc('milliseconds', greatest(clock_timestamp(), coalesce((select max(${scheduleFires.scheduledFor}) + interval '1 millisecond' from ${scheduleFires} where ${scheduleFires.userId} = ${input.userId} and ${scheduleFires.scheduleId} = ${routine.id}), clock_timestamp()))) + interval '1 microsecond'`;
        await tx.insert(scheduleFires).values({ userId: input.userId, scheduleId: routine.id, runId, runThreadId: threadId, scheduledFor, kind: "webhook", status: "pending" });
      }
      await queueRoutineExecution(tx, scope);
    } else {
      await tx.insert(runs).values({ id: runId, threadId, initiator: "person", status: "queued" });
      await storeExecutionIntent(tx, scope, ExecutionIntentSchema.parse({ version: 1, bot: { id: bot.id, instructions: bot.instructions, modelId: bot.modelId, runtimeKind: bot.runtimeKind, provider: bot.provider, runtimeEndpointUrl: bot.runtimeEndpointUrl, thinkingLevel: bot.thinkingLevel, reasoningDisplay: bot.reasoningDisplay, memberEdited: bot.memberEdited }, initiator: "person", continuesRoutine: false, userMessages: [{ id: crypto.randomUUID(), text: message.text }], resume: null, resumed: [], remote: [], admitted: false }));
    }
    const { text: _text, ...metadata } = message;
    const [received] = await tx.insert(messagingInbound).values({ userId: input.userId, integrationId: integration.id, integrationRevision: integration.revision, bindingId: binding.id, bindingRevision: binding.revision, ...metadata, serviceUrl: message.serviceUrl ?? null, routineIds: matches.map((row) => row.id), threadId, runId }).returning();
    await tx.insert(messagingRunOrigins).values({ ...scope, inboundId: received!.id });
    await audit("accepted", runId, threadId); return "accepted";
  });
}

/** The callback already owns the thread lock. Origins are immutable; recheck permissions at claim. */
export async function inheritMessagingRunOrigin(tx: DbTransaction, scope: RunScope, interruptedRunIds: readonly string[]): Promise<void> {
  if (!interruptedRunIds.length) return;
  const originals = await tx.select().from(messagingRunOrigins).where(and(eq(messagingRunOrigins.userId, scope.userId), eq(messagingRunOrigins.threadId, scope.threadId), inArray(messagingRunOrigins.runId, [...interruptedRunIds])));
  const ids = [...new Set(originals.map((row) => row.inboundId))];
  if (ids.length > 1) throw new Error("An approval cannot merge messaging origins");
  if (ids[0]) await tx.insert(messagingRunOrigins).values({ ...scope, inboundId: ids[0] }).onConflictDoNothing();
}

export async function listMessagingOutcomes(db: Db) {
  return db.select({ origin: messagingRunOrigins, run: runs, botId: threads.botId }).from(messagingRunOrigins)
    .innerJoin(runs, and(eq(runs.threadId, messagingRunOrigins.threadId), eq(runs.id, messagingRunOrigins.runId)))
    .innerJoin(threads, and(eq(threads.id, runs.threadId), eq(threads.userId, messagingRunOrigins.userId)))
    .where(and(inArray(runs.status, ["completed", "failed", "cancelled", "waiting_input", "waiting_takeover"]), sql`not exists (select 1 from ${messagingDeliveries} where ${messagingDeliveries.userId} = ${messagingRunOrigins.userId} and ${messagingDeliveries.threadId} = ${runs.threadId} and ${messagingDeliveries.runId} = ${runs.id} and ${messagingDeliveries.outcome} = ${runs.status} and ${messagingDeliveries.inboundId} = ${messagingRunOrigins.inboundId})`))
    .orderBy(runs.createdAt, runs.id).limit(100);
}

export async function queueMessagingOutcome(db: Db, input: { scope: RunScope; inboundId: string; outcome: RunStatus; text: string }) {
  await db.transaction(async (tx) => {
    const actorAllowed = await lockActorAccess(tx, input.scope.userId);
    const [origin] = await tx.select().from(messagingRunOrigins).where(and(eq(messagingRunOrigins.userId, input.scope.userId), eq(messagingRunOrigins.threadId, input.scope.threadId), eq(messagingRunOrigins.runId, input.scope.runId), eq(messagingRunOrigins.inboundId, input.inboundId)));
    if (!origin) return;
    const send = actorAllowed && input.text.length > 0;
    const [row] = await tx.insert(messagingDeliveries).values({ ...input.scope, inboundId: input.inboundId, outcome: input.outcome, status: send ? "pending" : "cancelled", text: input.text.slice(0, 16_384) }).onConflictDoNothing().returning();
    if (row && send) await stageBackgroundJob(tx, { job: { name: "messaging.deliver", payload: { userId: row.userId, deliveryId: row.id } }, availableAt: row.availableAt });
  });
}

export async function readMessagingReply(db: Db, scope: RunScope): Promise<string> {
  const rows = await db.select({ content: messages.content }).from(messages).innerJoin(threads, and(eq(threads.id, messages.threadId), eq(threads.userId, scope.userId)))
    .where(and(eq(messages.threadId, scope.threadId), eq(messages.runId, scope.runId), eq(messages.role, "assistant"))).orderBy(messages.createdAt, messages.id);
  return rows.map(({ content }) => typeof content === "object" && content !== null && "text" in content && typeof content.text === "string" ? content.text : "").filter(Boolean).join("\n\n");
}

export async function listMessagingDeliveries(db: Db, userId: string, botId: string) {
  return db.select({ delivery: messagingDeliveries, provider: messagingInbound.provider }).from(messagingDeliveries).innerJoin(messagingInbound, and(eq(messagingInbound.id, messagingDeliveries.inboundId), eq(messagingInbound.userId, userId)))
    .innerJoin(threads, and(eq(threads.id, messagingDeliveries.threadId), eq(threads.userId, userId), eq(threads.botId, botId)))
    .where(eq(messagingDeliveries.userId, userId)).orderBy(desc(messagingDeliveries.createdAt), desc(messagingDeliveries.id)).limit(50);
}

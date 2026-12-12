import { lockActorAccess } from "./actor-access.ts";
import { and, eq, sql } from "drizzle-orm";
import type { JobReceipt } from "@ownbot/contracts";
import type { Db, DbTransaction } from "../client.ts";
import { auditEvents, botIntegrations, bots, messagingBindings, messagingDeliveries, messagingInbound, threads } from "../schema.ts";
import { insertAuditEvent } from "./audit.ts";
import { cancelBackgroundJob, isCurrentBackgroundJob, retireBackgroundJob, stageBackgroundJob } from "./job-outbox.ts";

async function auditFailure(tx: DbTransaction, row: typeof messagingDeliveries.$inferSelect, outcome: string) {
  if (!row.auditId) return;
  const [prior] = await tx.select().from(auditEvents).where(and(eq(auditEvents.userId, row.userId), eq(auditEvents.id, row.auditId)));
  if (!prior) throw new Error("Delivery decision audit is missing");
  const { id, createdAt: _at, ...event } = prior;
  await insertAuditEvent(tx, { ...event, target: { ...event.target, outcome }, eventType: "action.failed", decidedEventId: id, errorName: "MessagingDeliveryError" });
}

async function destination(tx: DbTransaction, userId: string, inboundId: string) {
  if (!await lockActorAccess(tx, userId)) return;
  const [source] = await tx.select().from(messagingInbound).where(and(eq(messagingInbound.userId, userId), eq(messagingInbound.id, inboundId)));
  if (!source) return;
  const [integration] = await tx.select().from(botIntegrations).where(and(eq(botIntegrations.userId, userId), eq(botIntegrations.id, source.integrationId))).for("share");
  if (!integration?.enabled || !integration.secretId || integration.revision !== source.integrationRevision) return;
  const [binding] = await tx.select().from(messagingBindings).where(and(eq(messagingBindings.userId, userId), eq(messagingBindings.id, source.bindingId), eq(messagingBindings.integrationId, integration.id))).for("share");
  if (!binding?.enabled || !binding.replyEnabled || binding.revision !== source.bindingRevision) return;
  const [bot] = await tx.select().from(bots).where(and(eq(bots.userId, userId), eq(bots.id, integration.botId))).for("share");
  if (!bot || bot.archivedAt) return;
  const [thread] = await tx.select().from(threads).where(and(eq(threads.userId, userId), eq(threads.botId, bot.id), eq(threads.id, source.threadId), sql`${threads.archivedAt} is null`));
  if (!thread) return;
  return { source, integration };
}

export async function claimMessagingDelivery(db: Db, input: { userId: string; deliveryId: string; receipt: JobReceipt }) {
  if (input.receipt.userId !== input.userId || input.receipt.key !== `${input.userId}:messaging.deliver:${input.deliveryId}`) return;
  return db.transaction(async (tx) => {
    if (!await isCurrentBackgroundJob(tx, input.receipt)) return;
    const [row] = await tx.select().from(messagingDeliveries).where(and(eq(messagingDeliveries.userId, input.userId), eq(messagingDeliveries.id, input.deliveryId))).for("update");
    if (!row || !["pending", "sending"].includes(row.status)) { await retireBackgroundJob(tx, input.receipt); return; }
    const [clock] = await tx.execute<{ now: Date }>(sql`select clock_timestamp() as now`);
    const now = new Date(clock!.now);
    if (row.status === "sending") {
      if (row.leaseUntil && row.leaseUntil > now) return;
      await tx.update(messagingDeliveries).set({ status: "uncertain", leaseToken: null, leaseUntil: null }).where(eq(messagingDeliveries.id, row.id));
      await auditFailure(tx, row, "uncertain");
      await retireBackgroundJob(tx, input.receipt); return;
    }
    if (row.availableAt > now) { await stageBackgroundJob(tx, { job: { name: "messaging.deliver", payload: { userId: row.userId, deliveryId: row.id } }, availableAt: row.availableAt }); return; }
    const target = await destination(tx, row.userId, row.inboundId);
    if (!target || row.attempts >= 5) {
      await tx.update(messagingDeliveries).set({ status: target ? "failed" : "cancelled" }).where(eq(messagingDeliveries.id, row.id));
      await retireBackgroundJob(tx, input.receipt); return;
    }
    const audit = await insertAuditEvent(tx, { userId: row.userId, botId: target.integration.botId, threadId: row.threadId, runId: row.runId, toolCallId: null, initiatorKind: "person", eventType: "action.decided", action: "messaging.send", intent: "write", target: { integrationId: target.integration.id, bindingId: target.source.bindingId, deliveryId: row.id, provider: target.source.provider }, decision: "allow", decisionSource: "user_request", ruleId: null, ruleLabel: null, carriedOut: true, decidedEventId: null, errorName: null });
    const token = crypto.randomUUID();
    await tx.update(messagingDeliveries).set({ status: "sending", attempts: row.attempts + 1, leaseToken: token, leaseUntil: new Date(now.getTime() + 30_000), auditId: audit.id }).where(eq(messagingDeliveries.id, row.id));
    // Preserve a repair job even if this worker dies after sending but before acknowledging.
    await stageBackgroundJob(tx, { job: { name: "messaging.deliver", payload: { userId: row.userId, deliveryId: row.id } }, availableAt: new Date(now.getTime() + 30_000) });
    return { row, ...target, token };
  });
}

export async function authorizeMessagingSend(db: Db, input: { userId: string; deliveryId: string; token: string }): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(messagingDeliveries).where(and(eq(messagingDeliveries.userId, input.userId), eq(messagingDeliveries.id, input.deliveryId), eq(messagingDeliveries.leaseToken, input.token), eq(messagingDeliveries.status, "sending"), sql`${messagingDeliveries.leaseUntil} > clock_timestamp()`)).for("update");
    return !!row && !!await destination(tx, input.userId, row.inboundId);
  });
}

export async function finishMessagingDelivery(db: Db, input: { userId: string; deliveryId: string; token: string; status: "sent" | "failed" | "uncertain" | "cancelled" | "retry"; externalId?: string; retryAfterMs?: number }) {
  await db.transaction(async (tx) => {
    const [row] = await tx.select().from(messagingDeliveries).where(and(eq(messagingDeliveries.userId, input.userId), eq(messagingDeliveries.id, input.deliveryId), eq(messagingDeliveries.leaseToken, input.token), eq(messagingDeliveries.status, "sending"))).for("update");
    if (!row) return;
    if (input.status !== "sent") await auditFailure(tx, row, input.status);
    const retry = input.status === "retry" && row.attempts < 5 && await lockActorAccess(tx, input.userId);
    const availableAt = new Date(Date.now() + Math.min(300_000, Math.max(1000, input.retryAfterMs ?? 1000)));
    await tx.update(messagingDeliveries).set({ status: retry ? "pending" : input.status === "retry" ? "failed" : input.status, externalId: input.externalId?.slice(0, 1024) ?? null, leaseToken: null, leaseUntil: null, availableAt }).where(eq(messagingDeliveries.id, row.id));
    const job = { name: "messaging.deliver" as const, payload: { userId: row.userId, deliveryId: row.id } };
    if (retry) await stageBackgroundJob(tx, { job, availableAt });
    else {
      await cancelBackgroundJob(tx, job);
    }
  });
}

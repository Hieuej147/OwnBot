import { lockActorAccess } from "./actor-access.ts";
import { and, desc, eq, getTableColumns, inArray, isNull, ne, or, sql } from "drizzle-orm";
import type { Attachment } from "@ownbot/contracts";
import { backgroundJobKey, BOT_MESSAGE_MAX_CHARACTERS, BOT_MESSAGE_QUOTE_MAX_CHARACTERS, DEFAULT_BUSY_MESSAGE_MODE, QueueBotMessageSchema, RunLeaseSchema, SEND_BOT_MESSAGE_TOOL, type BotDeliveryReceipt, type BotMailboxEntry, type BotMailboxProgress, type BotMessageOrigin, type BotMessageView, type JobReceipt, type QueueBotMessage, type RunLease } from "@ownbot/contracts";
import { publishChanges, type Db, type DbTransaction } from "../client.ts";
import { botAccessCondition } from "./host-access.ts";
import { botDeliveries, botInboxes, bots, channelTasks, externalEffects, runs, threads, type Bot, type Run, type Thread } from "../schema.ts";
import { readRunResultText, TERMINAL_RUN_STATUSES } from "./run-result.ts";
import { deferBackgroundJob, deferBusyBackgroundJob, isCurrentBackgroundJob, lockCurrentBackgroundJob, retireBackgroundJob, stageBackgroundJob } from "./job-outbox.ts";
import { hasRunLease, ownedRun } from "./run-fence.ts";
import { createThread } from "./threads.ts";
import { transitionEffect } from "./effects.ts";
import { publishThreadChanges } from "./thread-changes.ts";
import { recordThreadReply } from "./thread-read-state.ts";

type InboxScope = { userId: string; botId: string };

/** Asks the worker that plays a thread's run to take steerable messages into it (payload: thread id). */
export const RUN_STEER_CHANNEL = "ownbot_steer";
type ReceiptScope = { userId: string; threadId: string; effectId: string; argsFingerprint: string };
type Delivery = typeof botDeliveries.$inferSelect;
type DeliveryScope = { userId: string; deliveryId: string };

function deliveryKey(scope: DeliveryScope) {
  return and(eq(botDeliveries.userId, scope.userId), eq(botDeliveries.id, scope.deliveryId));
}

function origin(row: Delivery): BotMessageOrigin {
  return {
    deliveryId: row.id, senderBotId: row.senderBotId, senderName: row.senderName, expectsReply: row.expectsReply,
    ...(row.replyToMessageId ? { replyToMessageId: row.replyToMessageId } : {}),
  };
}

export async function listLocalBotPeers(db: Db, scope: InboxScope) {
  const peers = db.select({ id: bots.id, name: bots.name, description: sql<string>`left(${bots.description}, 300)`.as("description") })
    .from(bots).where(and(eq(bots.userId, scope.userId), isNull(bots.archivedAt), ne(bots.id, scope.botId)))
    .orderBy(bots.name, bots.id).limit(100).as("peers");
  const runActivity = db.select({
    working: sql`bool_or(${runs.status} in ('leased', 'running'))`.as("working"),
    queued: sql`bool_or(${runs.status} = 'queued')`.as("run_queued"),
    lastActivity: sql`max(greatest(${runs.createdAt}, ${runs.leaseHeartbeatAt}, ${runs.finishedAt}))`.as("run_last_activity"),
  }).from(threads).innerJoin(runs, eq(runs.threadId, threads.id))
    .where(and(eq(threads.userId, scope.userId), eq(threads.botId, peers.id))).as("run_activity");
  const mailbox = db.select({
    queued: sql<number>`count(*) filter (where ${botDeliveries.status} = 'queued')::int`.as("mail_queued"),
    lastActivity: sql`max(${botDeliveries.createdAt})`.as("mail_last_activity"),
  }).from(botDeliveries).where(and(eq(botDeliveries.userId, scope.userId), eq(botDeliveries.recipientBotId, peers.id))).as("mailbox");
  const groupWork = db.select({
    queued: sql`bool_or(${channelTasks.status} = 'queued')`.as("group_queued"),
    lastActivity: sql`max(${channelTasks.updatedAt})`.as("group_last_activity"),
  }).from(channelTasks).where(and(eq(channelTasks.userId, scope.userId), eq(channelTasks.recipientBotId, peers.id))).as("group_work");
  const agents = await db.select({
    id: peers.id, name: peers.name, description: peers.description, queuedMessages: mailbox.queued,
    status: sql<"working" | "queued" | "ready">`case when ${runActivity.working} then 'working'
      when ${runActivity.queued} or ${mailbox.queued} > 0 or ${groupWork.queued} then 'queued' else 'ready' end`,
    lastActivityAt: sql`greatest(${runActivity.lastActivity}, ${mailbox.lastActivity}, ${groupWork.lastActivity})`.mapWith(runs.createdAt),
  }).from(peers).crossJoinLateral(runActivity).crossJoinLateral(mailbox).crossJoinLateral(groupWork).orderBy(peers.name, peers.id);
  return { agents };
}

/** Resolves or creates the dedicated private thread without adopting any existing chats. */
export async function ensureLocalBotInbox(db: Db | DbTransaction, scope: InboxScope): Promise<Thread | undefined> {
  return db.transaction(async (tx) => {
    if (!await lockActorAccess(tx, scope.userId)) return undefined;
    const [bot] = await tx.select({ id: bots.id }).from(bots).where(and(
      botAccessCondition(scope.userId), eq(bots.id, scope.botId), isNull(bots.archivedAt),
    )).for("update");
    if (!bot) return undefined;

    const [existing] = await tx.select({ thread: threads }).from(botInboxes).innerJoin(threads, and(
      eq(threads.id, botInboxes.threadId), eq(threads.userId, botInboxes.userId), eq(threads.botId, botInboxes.botId),
    )).where(and(eq(botInboxes.userId, scope.userId), eq(botInboxes.botId, scope.botId)));
    if (existing) return existing.thread;

    const thread = await createThread(tx, { ...scope, title: "Bot inbox" });
    await tx.insert(botInboxes).values({ ...scope, threadId: thread.id });
    return thread;
  });
}

async function findEffectDeliveries(db: Db | DbTransaction, scope: ReceiptScope): Promise<Delivery[]> {
  return db.select().from(botDeliveries).where(and(
    eq(botDeliveries.userId, scope.userId), eq(botDeliveries.sourceThreadId, scope.threadId),
    eq(botDeliveries.originEffectId, scope.effectId),
  )).orderBy(botDeliveries.recipientBotId);
}

function receipt(deliveries: readonly Delivery[]): BotDeliveryReceipt {
  return {
    status: "queued",
    deliveries: deliveries.map((delivery) => ({
      recipientAgentId: delivery.recipientBotId, messageId: delivery.id,
      threadId: delivery.redirectedFromThreadId ?? delivery.recipientThreadId,
    })),
  };
}

/** Receipt recovery is read-only, including when the original run has already stopped. */
export async function readBotDeliveryReceipt(db: Db | DbTransaction, scope: ReceiptScope): Promise<BotDeliveryReceipt | undefined> {
  const rows = await findEffectDeliveries(db, scope);
  return rows.length > 0 && rows.every((row) => row.argsFingerprint === scope.argsFingerprint) ? receipt(rows) : undefined;
}

/** Only either participating thread may see a delivery, and only under its owner. */
export async function getBotDeliveryForThread(
  db: Db | DbTransaction, scope: { userId: string; threadId: string; messageId: string },
): Promise<Delivery | undefined> {
  const [delivery] = await db.select().from(botDeliveries).where(and(
    eq(botDeliveries.userId, scope.userId), eq(botDeliveries.id, scope.messageId),
    or(eq(botDeliveries.sourceThreadId, scope.threadId), eq(botDeliveries.recipientThreadId, scope.threadId)),
  ));
  return delivery;
}

type QueueBotDeliveryResult =
  | { ok: true; receipt: BotDeliveryReceipt }
  | { ok: false; reason: "invalid_message" | "unavailable" | "source_not_active" | "invalid_effect" | "fingerprint_mismatch" | "invalid_reply" | "already_replied" };

/** The recipients of one send, without repeats, in lock order. */
export function sendRecipients(message: Pick<QueueBotMessage, "recipientAgentIds">): string[] {
  return [...new Set(message.recipientAgentIds.map((id) => id.toLowerCase()))].sort();
}

/** Only the run working on an admitted request may answer it, including its approval continuations. */
async function requestForReply(db: Db | DbTransaction, input: {
  userId: string; threadId: string; deliveryId: string; recipientBotId: string;
}) {
  const [request] = await db.select().from(botDeliveries).where(and(
    deliveryKey(input), eq(botDeliveries.recipientThreadId, input.threadId),
    eq(botDeliveries.senderBotId, input.recipientBotId), eq(botDeliveries.status, "admitted"),
    eq(botDeliveries.expectsReply, true), isNull(botDeliveries.replyToMessageId),
  ));
  return request;
}

/**
 * Lock the source, every recipient inbox and the archived-reply fallback (in id order) before
 * locking a run or effect. Any unavailable recipient fails the whole send: one send is one decision.
 */
async function deliveryEndpoints(tx: DbTransaction, scope: {
  userId: string; threadId: string; recipientBotIds: readonly string[]; replyThreadId?: string | undefined;
}) {
  const { userId, threadId, recipientBotIds, replyThreadId } = scope;
  const inboxes = await tx.select({ botId: botInboxes.botId, threadId: botInboxes.threadId }).from(botInboxes).where(and(
    eq(botInboxes.userId, userId), inArray(botInboxes.botId, [...recipientBotIds]),
  ));
  const ids = [threadId, ...inboxes.map((inbox) => inbox.threadId), ...(replyThreadId ? [replyThreadId] : [])];
  const endpoints = await tx.select().from(threads).where(and(
    eq(threads.userId, userId), inArray(threads.id, ids),
  )).orderBy(threads.id).for("update");
  const source = endpoints.find((row) => row.id === threadId);
  if (!source || recipientBotIds.length === 0 || recipientBotIds.includes(source.botId)) return;
  const targets = new Map<string, Thread>();
  for (const recipientBotId of recipientBotIds) {
    const inbox = inboxes.find((row) => row.botId === recipientBotId);
    const target = endpoints.find((row) => row.id === replyThreadId && !row.archivedAt && row.botId === recipientBotId)
      ?? endpoints.find((row) => row.id === inbox?.threadId);
    if (!target || target.archivedAt || target.botId !== recipientBotId) return;
    targets.set(recipientBotId, target);
  }
  const active = await tx.select({ id: bots.id, name: bots.name }).from(bots).where(and(
    eq(bots.userId, userId), inArray(bots.id, [source.botId, ...recipientBotIds]),
    isNull(bots.archivedAt),
  )).orderBy(bots.id).for("share");
  const sender = active.find((bot) => bot.id === source.botId);
  if (!sender || active.length !== recipientBotIds.length + 1) return;
  return { source, targets, senderName: sender.name };
}

const deliveryThreads = { sourceThreadId: botDeliveries.sourceThreadId, recipientThreadId: botDeliveries.recipientThreadId };

async function publishDeliveryThreadChanges(tx: DbTransaction, deliveries: readonly Pick<Delivery, keyof typeof deliveryThreads>[]) {
  await publishThreadChanges(tx, deliveries.flatMap(({ sourceThreadId, recipientThreadId }) => [sourceThreadId, recipientThreadId]));
}

/** Bot-to-bot work is part of only its owner's bot list, so the rest of a shared bot's audience is not told. */
async function publishDeliveryChanges(tx: DbTransaction, deliveries: readonly Pick<Delivery, "userId" | keyof typeof deliveryThreads>[]) {
  await publishChanges(tx, [{ userIds: deliveries.map(({ userId }) => userId), change: { topic: "bots" } }]);
  await publishDeliveryThreadChanges(tx, deliveries);
}

async function insertDelivery(tx: DbTransaction, input: typeof botDeliveries.$inferInsert): Promise<Delivery | undefined> {
  const [delivery] = await tx.insert(botDeliveries).values(input)
    .onConflictDoNothing({ target: [botDeliveries.userId, botDeliveries.replyToMessageId] }).returning();
  if (!delivery) return;
  await stageBackgroundJob(tx, {
    job: { name: "bot.delivery", payload: { userId: delivery.userId, deliveryId: delivery.id } }, availableAt: delivery.createdAt,
  });
  return delivery;
}

/** The caller resolves the inbox first and owns the transaction for delivery and its outbox job. */
export async function queueBotDelivery(tx: DbTransaction, input: {
  lease: RunLease; effectId: string; argsFingerprint: string; message: QueueBotMessage; attachments?: Attachment[];
}): Promise<QueueBotDeliveryResult> {
  const parsed = QueueBotMessageSchema.safeParse(input.message);
  if (!parsed.success || (parsed.data.paths?.length ?? 0) !== (input.attachments?.length ?? 0)) return { ok: false, reason: "invalid_message" };
  const lease = RunLeaseSchema.parse(input.lease);
  const { userId, threadId, runId } = lease;
  const recipientBotIds = sendRecipients(parsed.data);
  const text = parsed.data.text.trim();
  const replyToMessageId = parsed.data.replyToMessageId?.toLowerCase();
  // A reply answers one request, so it goes to that request's sender alone.
  if (replyToMessageId && recipientBotIds.length !== 1) return { ok: false, reason: "invalid_reply" };
  const expectsReply = !replyToMessageId && parsed.data.expectsReply !== false;
  const scope = { userId, threadId, effectId: input.effectId, argsFingerprint: input.argsFingerprint };
  const request = replyToMessageId ? await requestForReply(tx, { userId, threadId, deliveryId: replyToMessageId, recipientBotId: recipientBotIds[0]! }) : undefined;
  if (replyToMessageId && !request) return { ok: false, reason: "invalid_reply" };
  const endpoints = await deliveryEndpoints(tx, { userId, threadId, recipientBotIds, replyThreadId: request?.sourceThreadId });
  if (!endpoints) return { ok: false, reason: "unavailable" };
  const { source, targets, senderName } = endpoints;

  const prior = await findEffectDeliveries(tx, scope);
  if (prior.length > 0) {
    return prior.every((row) => row.argsFingerprint === input.argsFingerprint && row.text === text &&
      row.expectsReply === expectsReply && row.replyToMessageId === (replyToMessageId ?? null)) &&
      prior.map((row) => row.recipientBotId).join() === recipientBotIds.join()
      ? { ok: true, receipt: receipt(prior) }
      : { ok: false, reason: "fingerprint_mismatch" };
  }
  if (source.archivedAt) return { ok: false, reason: "unavailable" };
  if (!(await hasRunLease(tx, lease, { allowStop: false }))) return { ok: false, reason: "source_not_active" };
  const [run] = await tx.select({ botMessage: runs.botMessage }).from(runs).where(ownedRun(lease));
  if ((run?.botMessage?.deliveryId ?? null) !== (replyToMessageId ?? null)) return { ok: false, reason: "invalid_reply" };

  const [effect] = await tx.select({ argsFingerprint: externalEffects.argsFingerprint }).from(externalEffects).where(and(
    eq(externalEffects.id, input.effectId), eq(externalEffects.userId, userId),
    eq(externalEffects.threadId, source.id), eq(externalEffects.botId, source.botId),
    eq(externalEffects.tool, SEND_BOT_MESSAGE_TOOL), eq(externalEffects.intent, "write"), eq(externalEffects.status, "executing"),
    sql`coalesce(${externalEffects.executedRunId}, ${externalEffects.runId}) = ${runId}`,
  )).for("share");
  if (!effect) return { ok: false, reason: "invalid_effect" };
  if (effect.argsFingerprint !== input.argsFingerprint) return { ok: false, reason: "fingerprint_mismatch" };

  const deliveries: Delivery[] = [];
  for (const recipientBotId of recipientBotIds) {
    const delivery = await insertDelivery(tx, {
      userId, senderBotId: source.botId, senderName,
      sourceThreadId: source.id, sourceRunId: runId, recipientBotId, recipientThreadId: targets.get(recipientBotId)!.id,
      originEffectId: input.effectId, argsFingerprint: input.argsFingerprint, text, expectsReply, replyToMessageId, attachments: input.attachments,
    });
    // Only a reply can conflict (one reply per request), and a reply has one recipient.
    if (!delivery) return { ok: false, reason: "already_replied" };
    await recordThreadReply(tx, { userId, threadId: delivery.recipientThreadId }, { kind: "delivery", id: delivery.id });
    deliveries.push(delivery);
  }
  if (!(await transitionEffect(tx, { ...scope, from: ["executing"], to: "completed" })).ok) {
    throw new Error("Bot delivery effect could not complete");
  }
  await publishDeliveryChanges(tx, deliveries);
  return { ok: true, receipt: receipt(deliveries) };
}

/** Called by each terminal writer in its own transaction, after the projection is written. */
export async function stageBotReply(tx: DbTransaction, userId: string, run: Run): Promise<void> {
  if (!run.botMessage?.expectsReply || run.botMessage.replyToMessageId || !run.finishedAt) return;
  await stageBackgroundJob(tx, {
    job: { name: "bot.reply", payload: { userId, deliveryId: run.botMessage.deliveryId, runId: run.id } },
    availableAt: run.finishedAt,
  });
}

type ReplyScope = DeliveryScope & { runId: string };
export async function relayBotReply(db: Db, scope: ReplyScope, jobReceipt: JobReceipt): Promise<void> {
  const job = { name: "bot.reply" as const, payload: scope };
  if (jobReceipt.userId !== scope.userId || jobReceipt.key !== backgroundJobKey(job)) return;
  if (!(await isCurrentBackgroundJob(db, jobReceipt))) return;
  const [request] = await db.select().from(botDeliveries).where(and(
    deliveryKey(scope), eq(botDeliveries.status, "admitted"), eq(botDeliveries.expectsReply, true), isNull(botDeliveries.interruptedAt),
  ));
  if (request) await ensureLocalBotInbox(db, { userId: scope.userId, botId: request.senderBotId });
  await db.transaction(async (tx) => {
    // Locked first: a duplicate of this job waits here and then finds it retired.
    if (!(await lockCurrentBackgroundJob(tx, jobReceipt))) return;
    if (!await lockActorAccess(tx, scope.userId)) { await retireBackgroundJob(tx, jobReceipt); return; }
    const endpoints = request && await deliveryEndpoints(tx, {
      userId: scope.userId, threadId: request.recipientThreadId, recipientBotIds: [request.senderBotId], replyThreadId: request.sourceThreadId,
    });
    if (request && endpoints) {
      const runScope = { userId: scope.userId, threadId: endpoints.source.id, runId: scope.runId };
      const [run] = await tx.select({ status: runs.status, botMessage: runs.botMessage }).from(runs).where(ownedRun(runScope));
      if (run?.botMessage?.deliveryId === request.id && TERMINAL_RUN_STATUSES.includes(run.status)) {
        const text = await readRunResultText(tx, { ...runScope, status: run.status }, BOT_MESSAGE_MAX_CHARACTERS);
        const reply = await insertDelivery(tx, {
          userId: scope.userId, senderBotId: request.recipientBotId, senderName: endpoints.senderName,
          sourceThreadId: endpoints.source.id, sourceRunId: scope.runId, recipientBotId: request.senderBotId,
          recipientThreadId: endpoints.targets.get(request.senderBotId)!.id, replyToMessageId: request.id, text, expectsReply: false,
        });
        if (reply) {
          await recordThreadReply(tx, { userId: scope.userId, threadId: reply.recipientThreadId }, { kind: "delivery", id: reply.id });
          await publishDeliveryChanges(tx, [reply]);
        }
      }
    }
    if (!(await retireBackgroundJob(tx, jobReceipt))) throw new Error("Bot reply job was replaced during relay");
  });
}

/**
 * The queued replies of a thread that wait for teammates: a reply to a
 * request sent to several teammates waits while another of them has not settled that request, so
 * the requester reads every answer in one turn. A teammate has settled when its delivery was
 * discarded, it answered, or its run ended with no reply left to relay.
 */
async function heldReplyIds(tx: DbTransaction, scope: { userId: string; threadId: string }): Promise<Set<string>> {
  const rows = await tx.execute<{ id: string }>(sql`
    select reply.id from bot_deliveries reply
    join bot_deliveries request on request.user_id = reply.user_id and request.id = reply.reply_to_message_id
    where reply.user_id = ${scope.userId} and reply.recipient_thread_id = ${scope.threadId} and reply.status = 'queued'
      and request.origin_effect_id is not null
      and exists (
        select 1 from bot_deliveries sibling
        where sibling.user_id = request.user_id and sibling.origin_effect_id = request.origin_effect_id
          and sibling.id <> request.id and sibling.status <> 'discarded' and sibling.interrupted_at is null
          and not exists (select 1 from bot_deliveries answer where answer.user_id = sibling.user_id and answer.reply_to_message_id = sibling.id)
          and (
            sibling.status = 'queued'
            or exists (select 1 from runs run where run.thread_id = sibling.recipient_thread_id and run.id = sibling.recipient_run_id
              and run.status not in ('completed', 'failed', 'cancelled'))
            or exists (select 1 from job_outbox job where job.user_id = sibling.user_id and job.operation = 'enqueue'
              and job.job->>'name' = 'bot.reply' and job.job->'payload'->>'deliveryId' = sibling.id::text)
          )
      )`);
  return new Set([...rows].map((row) => row.id));
}

/** A joined turn's message: each teammate's text under its own sender. */
export interface AdmittedBotMessage { text: string; botMessage: BotMessageOrigin; attachments?: Attachment[] }

/**
 * Serialize the recipient inbox and commit admission and receipt consumption together. A reply
 * whose request went to several teammates starts in one turn with the other answers to it.
 */
export async function dispatchBotDelivery(db: Db, scope: DeliveryScope, jobReceipt: JobReceipt, admit: (
  tx: DbTransaction, input: { bot: Bot; thread: Thread; messages: AdmittedBotMessage[] },
) => Promise<{ runId: string; messageIds: string[] } | undefined>): Promise<void> {
  if (jobReceipt.userId !== scope.userId || jobReceipt.key !== backgroundJobKey({ name: "bot.delivery", payload: scope })) return;
  await db.transaction(async (tx) => {
    const [destination] = await tx.select().from(botDeliveries).where(deliveryKey(scope));
    const [fallback] = destination?.replyToMessageId ? await tx.select({ threadId: botInboxes.threadId }).from(botInboxes).where(and(
      eq(botInboxes.userId, scope.userId), eq(botInboxes.botId, destination.recipientBotId),
    )) : [];
    const endpoints = destination ? await tx.select().from(threads).where(and(
      eq(threads.userId, scope.userId), inArray(threads.id, [destination.recipientThreadId, ...(fallback ? [fallback.threadId] : [])]),
    )).orderBy(threads.id).for("update") : [];
    if (!(await isCurrentBackgroundJob(tx, jobReceipt))) return;
    if (!await lockActorAccess(tx, scope.userId)) { await retireBackgroundJob(tx, jobReceipt); return; }

    const [delivery] = await tx.select().from(botDeliveries).where(deliveryKey(scope)).for("update");
    const thread = endpoints.find((row) => row.id === delivery?.recipientThreadId);
    if (!thread || delivery?.status !== "queued") {
      await retireBackgroundJob(tx, jobReceipt);
      return;
    }
    const [bot] = await tx.select().from(bots).where(and(
      eq(bots.userId, scope.userId), eq(bots.id, delivery.recipientBotId), isNull(bots.archivedAt),
    )).for("share");
    const fallbackThread = endpoints.find((row) => row.id === fallback?.threadId && row.id !== thread.id && !row.archivedAt);
    if (bot && thread.archivedAt && fallbackThread?.botId === bot.id) {
      await tx.update(botDeliveries).set({ recipientThreadId: fallbackThread.id, redirectedFromThreadId: thread.id }).where(deliveryKey(scope));
      await recordThreadReply(tx, { userId: scope.userId, threadId: fallbackThread.id }, { kind: "delivery", id: delivery.id });
      await deferBackgroundJob(tx, jobReceipt);
      await publishThreadChanges(tx, [delivery.sourceThreadId, thread.id, fallbackThread.id]);
      return;
    }
    const [inbox] = delivery.replyToMessageId ? [] : await tx.select({ threadId: botInboxes.threadId }).from(botInboxes).where(and(
      eq(botInboxes.userId, scope.userId), eq(botInboxes.botId, delivery.recipientBotId), eq(botInboxes.threadId, thread.id),
    ));
    let changedDeliveries: readonly Delivery[] = [delivery];
    if (!bot || thread.archivedAt || thread.botId !== bot.id || (!delivery.replyToMessageId && !inbox)) {
      await tx.update(botDeliveries).set({ status: "discarded", discardReason: "recipient_unavailable" }).where(deliveryKey(scope));
    } else {
      const queued = await tx.select().from(botDeliveries).where(and(
        eq(botDeliveries.userId, scope.userId), eq(botDeliveries.recipientThreadId, thread.id), eq(botDeliveries.status, "queued"),
      )).orderBy(botDeliveries.createdAt, botDeliveries.id).for("update");
      // A held reply keeps its place for later and never blocks the messages behind it.
      const held = await heldReplyIds(tx, { userId: scope.userId, threadId: thread.id });
      const startable = queued.filter((row) => !held.has(row.id));
      const joined = startable[0]?.id === delivery.id ? await repliesToStartWith(tx, delivery, startable) : [];
      const admitted = joined.length > 0
        ? await admit(tx, { bot, thread, messages: joined.map((row) => ({
          text: row.text, botMessage: origin(row), ...(row.attachments ? { attachments: row.attachments } : {}),
        })) })
        : undefined;
      if (!admitted) {
        // A busy recipient may take a notice or a lone answer into its running turn (steer).
        if (!delivery.expectsReply && !delivery.attachments) await tx.execute(sql`select pg_notify(${RUN_STEER_CHANNEL}, ${thread.id})`);
        await deferBusyBackgroundJob(tx, jobReceipt, { threadId: thread.id });
        return;
      }
      changedDeliveries = joined;
      for (const [index, row] of joined.entries()) {
        await tx.update(botDeliveries).set({
          status: "admitted", recipientRunId: admitted.runId, recipientMessageId: admitted.messageIds[index]!,
        }).where(deliveryKey({ userId: scope.userId, deliveryId: row.id }));
      }
    }
    if (!(await retireBackgroundJob(tx, jobReceipt))) throw new Error("Bot delivery job was replaced during dispatch");
    await publishDeliveryChanges(tx, changedDeliveries);
  });
}

/**
 * The deliveries that start in one turn with this one: the other
 * startable answers to the same multi-recipient request. Anything else starts alone.
 */
async function repliesToStartWith(tx: DbTransaction, delivery: Delivery, startable: readonly Delivery[]): Promise<Delivery[]> {
  if (!delivery.replyToMessageId) return [delivery];
  const answered = startable.filter((row) => row.replyToMessageId !== null);
  const requests = answered.length === 0 ? [] : await tx.select({ id: botDeliveries.id, originEffectId: botDeliveries.originEffectId })
    .from(botDeliveries).where(and(eq(botDeliveries.userId, delivery.userId), inArray(botDeliveries.id, answered.map((row) => row.replyToMessageId!))));
  const effectOf = new Map(requests.map((row) => [row.id, row.originEffectId]));
  const effect = effectOf.get(delivery.replyToMessageId);
  if (!effect) return [delivery];
  return [delivery, ...answered.filter((row) => row.id !== delivery.id && effectOf.get(row.replyToMessageId!) === effect)];
}

/** The text a teammate receives when the work it was given is taken back. */
function interruptionNotice(callerName: string, deliveryIds: readonly string[], reason: string | undefined): string {
  const reasonText = reason?.trim();
  return [
    `${callerName} withdrew the work it sent you (${deliveryIds.map((id) => `request ${id}`).join(", ")}). That run was stopped.`,
    ...(reasonText ? [`Reason: ${reasonText}`] : []),
    "Treat the withdrawn request as closed unless a new request arrives. This note needs no reply.",
  ].join("\n");
}

export type InterruptBotWorkResult =
  | { status: "not_found" }
  | { status: "refused"; reason: "self" | "shared_work" | "other_work"; cancelledMessages: number }
  | { status: "done"; interruptedRunId: string | null; cancelledMessages: number; stop?: { threadId: string; runId: string } };

/**
 * interrupt_agent: a bot takes back the work it gave a teammate.
 * Its queued requests to that teammate are cancelled first, whatever the running turn is. A
 * running turn is stopped only when every message it runs came from the caller; a turn that a
 * person, a routine, a group or another bot started, or that another sender joined, is refused.
 * The stopped request gets no automatic reply, and the teammate is told why in a notice that
 * needs no answer. Repeating the call (same effect) changes nothing.
 */
export async function interruptBotWork(db: Db, input: {
  userId: string; callerBotId: string; sourceThreadId: string; sourceRunId: string; effectId: string; argsFingerprint: string;
  targetBotId: string; reason?: string | undefined;
}): Promise<InterruptBotWorkResult> {
  const targetBotId = input.targetBotId.toLowerCase();
  if (targetBotId === input.callerBotId) return { status: "refused", reason: "self", cancelledMessages: 0 };
  const inbox = await ensureLocalBotInbox(db, { userId: input.userId, botId: targetBotId });
  if (!inbox) return { status: "not_found" };
  return db.transaction(async (tx) => {
    const [caller] = await tx.select({ name: bots.name }).from(bots).where(and(eq(bots.userId, input.userId), eq(bots.id, input.callerBotId)));
    if (!caller) return { status: "not_found" };
    const cancelled = await tx.update(botDeliveries).set({ status: "discarded", discardReason: "cancelled" }).where(and(
      eq(botDeliveries.userId, input.userId), eq(botDeliveries.recipientBotId, targetBotId), eq(botDeliveries.senderBotId, input.callerBotId),
      eq(botDeliveries.status, "queued"),
      // An answer is not work the caller gave, and the teammate may hold it for its other answers.
      or(isNull(botDeliveries.replyToMessageId), eq(botDeliveries.expectsReply, true)),
      // This call's own notice, on a repeat, is not work to take back.
      or(isNull(botDeliveries.originEffectId), ne(botDeliveries.originEffectId, input.effectId)),
    )).returning(deliveryThreads);
    const cancelledMessages = cancelled.length;
    const working = await tx.select({ delivery: botDeliveries, run: { threadId: runs.threadId, id: runs.id } }).from(botDeliveries)
      .innerJoin(runs, and(eq(runs.threadId, botDeliveries.recipientThreadId), eq(runs.id, botDeliveries.recipientRunId)))
      .where(and(
        eq(botDeliveries.userId, input.userId), eq(botDeliveries.recipientBotId, targetBotId), eq(botDeliveries.status, "admitted"),
        inArray(runs.status, ["queued", "leased", "running", "waiting_input", "waiting_takeover"]),
      )).orderBy(botDeliveries.createdAt).for("update", { of: botDeliveries });
    const run = working[0]?.run;
    const turn = run ? working.filter((row) => row.run.threadId === run.threadId && row.run.id === run.id).map((row) => row.delivery) : [];
    if (run && !turn.every((delivery) => delivery.senderBotId === input.callerBotId)) {
      if (cancelledMessages) await publishChanges(tx, [{ userIds: [input.userId], change: { topic: "bots" } }]);
      await publishDeliveryThreadChanges(tx, cancelled);
      return {
        status: "refused", reason: turn.some((delivery) => delivery.senderBotId === input.callerBotId) ? "shared_work" : "other_work",
        cancelledMessages,
      };
    }
    if (run) {
      const stopped = turn.map((delivery) => delivery.id);
      // A stopped request sends no automatic reply when its run ends.
      const interrupted = await tx.update(botDeliveries).set({ interruptedAt: sql`now()` }).where(and(
        eq(botDeliveries.userId, input.userId), inArray(botDeliveries.id, stopped), isNull(botDeliveries.interruptedAt),
      )).returning(deliveryThreads);
      cancelled.push(...interrupted);
      // One notice per call: a repeat of the same effect finds the one already sent.
      const [sent] = await tx.select({ id: botDeliveries.id }).from(botDeliveries).where(and(
        eq(botDeliveries.userId, input.userId), eq(botDeliveries.originEffectId, input.effectId), eq(botDeliveries.recipientBotId, targetBotId),
      )).limit(1);
      if (!sent) {
        const notice = await insertDelivery(tx, {
          userId: input.userId, senderBotId: input.callerBotId, senderName: caller.name,
          sourceThreadId: input.sourceThreadId, sourceRunId: input.sourceRunId,
          recipientBotId: targetBotId, recipientThreadId: run.threadId,
          originEffectId: input.effectId, argsFingerprint: input.argsFingerprint,
          text: interruptionNotice(caller.name, stopped, input.reason), expectsReply: false,
        });
        if (notice) cancelled.push(notice);
      }
    }
    if (run || cancelledMessages) await publishChanges(tx, [{ userIds: [input.userId], change: { topic: "bots" } }]);
    await publishDeliveryThreadChanges(tx, cancelled);
    return {
      status: "done", interruptedRunId: run?.id ?? null, cancelledMessages,
      ...(run ? { stop: { threadId: run.threadId, runId: run.id } } : {}),
    };
  });
}

/**
 * The queued messages a running turn of this thread may take in while it runs: a
 * notice, a result or an answer, never a request (it asks for work, so it gets its own turn), and
 * never one answer of several to the same request (they start together). The recipient bot's busy
 * message mode must be steer, which is the default.
 */
export async function listSteerableDeliveries(db: Db, scope: { userId: string; threadId: string }) {
  const rows = await db.execute<{ id: string }>(sql`
    select delivery.id from bot_deliveries delivery
    join bots bot on bot.id = delivery.recipient_bot_id and bot.user_id = delivery.user_id
    where delivery.user_id = ${scope.userId} and delivery.recipient_thread_id = ${scope.threadId}
      and delivery.status = 'queued' and delivery.expects_reply = false and delivery.attachments is null
      and coalesce(bot.busy_message_mode, ${DEFAULT_BUSY_MESSAGE_MODE}) = 'steer'
      and (delivery.reply_to_message_id is null or not exists (
        select 1 from bot_deliveries request
        join bot_deliveries sibling on sibling.user_id = request.user_id and sibling.origin_effect_id = request.origin_effect_id and sibling.id <> request.id
        where request.user_id = delivery.user_id and request.id = delivery.reply_to_message_id
      ))
    order by delivery.created_at, delivery.id`);
  const ids = [...rows].map((row) => row.id);
  if (ids.length === 0) return [];
  const deliveries = await db.select({ ...getTableColumns(botDeliveries), steerCreatedAt: sql<string>`(${botDeliveries.createdAt} at time zone 'UTC')::text` })
    .from(botDeliveries).where(and(eq(botDeliveries.userId, scope.userId), inArray(botDeliveries.id, ids)));
  return ids.map((id) => deliveries.find((row) => row.id === id)!).map((row) => ({ id: row.id, text: row.text, botMessage: origin(row), createdAt: row.steerCreatedAt }));
}

/** Records that the running turn took the message in, as the user message it wrote. False when it was taken already. */
export async function admitSteeredDelivery(db: Db, scope: { userId: string; threadId: string; runId: string; deliveryId: string; messageId: string }): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [delivery] = await tx.update(botDeliveries).set({ status: "admitted", recipientRunId: scope.runId, recipientMessageId: scope.messageId }).where(and(
      eq(botDeliveries.userId, scope.userId), eq(botDeliveries.id, scope.deliveryId), eq(botDeliveries.recipientThreadId, scope.threadId),
      eq(botDeliveries.status, "queued"), isNull(botDeliveries.attachments),
    )).returning({ ...deliveryThreads, userId: botDeliveries.userId });
    if (delivery) await publishDeliveryChanges(tx, [delivery]);
    return delivery !== undefined;
  });
}

/** The start of each request that `rows` answer, by request id, for the quote above a reply. */
async function requestQuotes(db: Db, userId: string, rows: readonly Delivery[]): Promise<Map<string, string>> {
  const ids = [...new Set(rows.flatMap((row) => (row.replyToMessageId ? [row.replyToMessageId] : [])))];
  if (ids.length === 0) return new Map();
  const requests = await db.select({ id: botDeliveries.id, text: botDeliveries.text }).from(botDeliveries)
    .where(and(eq(botDeliveries.userId, userId), inArray(botDeliveries.id, ids)));
  return new Map(requests.map((request) => [request.id, request.text.slice(0, BOT_MESSAGE_QUOTE_MAX_CHARACTERS)]));
}

function messageView(row: Delivery, quotes: ReadonlyMap<string, string>): BotMessageView {
  const quote = row.replyToMessageId ? quotes.get(row.replyToMessageId) : undefined;
  return { ...origin(row), sourceThreadId: row.sourceThreadId, ...(quote !== undefined ? { quote } : {}) };
}

/** The view of the teammate messages a thread admitted (source link, request quote), by delivery id. */
export async function viewAdmittedBotMessages(db: Db, scope: { userId: string; threadId: string; deliveryIds: readonly string[] }) {
  if (scope.deliveryIds.length === 0) return new Map<string, BotMessageView>();
  const rows = await db.select().from(botDeliveries).where(and(
    eq(botDeliveries.userId, scope.userId), eq(botDeliveries.recipientThreadId, scope.threadId), inArray(botDeliveries.id, [...scope.deliveryIds]),
  ));
  const quotes = await requestQuotes(db, scope.userId, rows);
  return new Map(rows.map((row) => [row.id, messageView(row, quotes)]));
}

/** Where an outgoing message stands; a reply ends the wait, a stop or a discard ends it without one. */
function progressOf(row: Delivery, replied: boolean, runStatus: Run["status"] | undefined): BotMailboxProgress {
  if (row.interruptedAt || row.discardReason === "cancelled") return "stopped";
  if (row.status === "discarded") return "failed";
  if (replied) return "replied";
  if (row.status === "queued") return "asked";
  // A request's run ended without a reply yet: its reply is still being relayed.
  return row.expectsReply || (runStatus !== undefined && !TERMINAL_RUN_STATUSES.includes(runStatus)) ? "working" : "delivered";
}

/** Bound mailbox entries outside the message tree, scoped to each participant and owner. */
export async function listBotMailbox(db: Db, scope: { userId: string; threadId: string }): Promise<BotMailboxEntry[]> {
  const load = (thread: typeof botDeliveries.sourceThreadId | typeof botDeliveries.recipientThreadId) => db.select().from(botDeliveries)
    .where(and(eq(botDeliveries.userId, scope.userId), eq(thread, scope.threadId)))
    .orderBy(desc(botDeliveries.createdAt), desc(botDeliveries.id)).limit(50);
  const [inbound, outbound] = await Promise.all([load(botDeliveries.recipientThreadId), load(botDeliveries.sourceThreadId)]);
  const rows = [...inbound, ...outbound];
  const outboundIds = outbound.map((row) => row.id);
  const runIds = [...new Set(outbound.flatMap((row) => (row.recipientRunId ? [row.recipientRunId] : [])))];
  const botIds = [...new Set(rows.map((row) => row.recipientBotId))];
  const [quotes, replies, recipientRuns, recipients] = await Promise.all([
    requestQuotes(db, scope.userId, inbound),
    outboundIds.length === 0 ? [] : db.select({ replyTo: botDeliveries.replyToMessageId }).from(botDeliveries)
      .where(and(eq(botDeliveries.userId, scope.userId), inArray(botDeliveries.replyToMessageId, outboundIds))),
    runIds.length === 0 ? [] : db.select({ id: runs.id, status: runs.status }).from(runs).innerJoin(threads, eq(threads.id, runs.threadId))
      .where(and(eq(threads.userId, scope.userId), inArray(runs.id, runIds))),
    botIds.length === 0 ? [] : db.select({ id: bots.id, name: bots.name }).from(bots).where(and(eq(bots.userId, scope.userId), inArray(bots.id, botIds))),
  ]);
  const answered = new Set(replies.map((reply) => reply.replyTo));
  const runStatus = new Map(recipientRuns.map((run) => [run.id, run.status]));
  const names = new Map(recipients.map((bot) => [bot.id, bot.name]));
  return rows.map((row) => ({
    ...messageView(row, quotes), text: row.text, status: row.status, createdAt: row.createdAt.toISOString(), discardReason: row.discardReason,
    direction: row.recipientThreadId === scope.threadId ? "inbound" as const : "outbound" as const,
    recipientBotId: row.recipientBotId, recipientName: names.get(row.recipientBotId) ?? "",
    progress: progressOf(row, answered.has(row.id), row.recipientRunId ? runStatus.get(row.recipientRunId) : undefined),
  }));
}

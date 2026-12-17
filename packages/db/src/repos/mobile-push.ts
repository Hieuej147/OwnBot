import { botWaits, tasks, taskUpdates } from "../schema.ts";
import { and, count, eq, gt, inArray, isNotNull, isNull, lt, notInArray, sql } from "drizzle-orm";
import { MOBILE_PUSH_CHANNELS, type JobReceipt, type MobilePushSettingsPatch } from "@ownbot/contracts";
import type { Db, DbTransaction } from "../client.ts";
import { bots, channelBotThreads, channels, channelTasks, hostDeviceKeys, messages, mobilePushDeliveries, mobilePushEvents, mobilePushTokens, notSetupMessage, runInterrupts, runs, threads } from "../schema.ts";
import { countUnreadChannels } from "./channels.ts";
import { botAccessCondition } from "./host-access.ts";
import { deferBackgroundJob, lockCurrentBackgroundJob, retireBackgroundJob, stageBackgroundJob } from "./job-outbox.ts";
import { unreadThread } from "./thread-read-state.ts";
import { channelThreadGuard } from "./threads.ts";

const SEND_LIMIT = 100;
const MAX_ATTEMPTS = 3;
const EVENT_LIFETIME = 60 * 60_000;
const RECEIPT_DELAY = 15 * 60_000;
const EVENT_RETENTION = 24 * 60 * 60_000;
const later = (ms: number) => new Date(Date.now() + ms);

export function mobilePushEnabled(env = process.env): boolean {
  return env.OWNBOT_MOBILE_PUSH_ENABLED === "true";
}

function tokenOwner(userId: string) {
  return sql`exists (select 1 from ${hostDeviceKeys} where ${hostDeviceKeys.id} = ${mobilePushTokens.deviceId} and ${hostDeviceKeys.userId} = ${userId})`;
}

function deviceScope(userId: string, deviceId: string) {
  return and(tokenOwner(userId), eq(mobilePushTokens.deviceId, deviceId));
}

export async function mobilePushRegistration(db: Db, userId: string, deviceId: string): Promise<string | null> {
  const [row] = await db.select({ id: mobilePushTokens.id }).from(mobilePushTokens).where(deviceScope(userId, deviceId));
  return row?.id ?? null;
}

const settingsFields = { messages: mobilePushTokens.messages, attention: mobilePushTokens.attention, routines: mobilePushTokens.routines };

function settingsScope(userId: string, deviceId: string, registrationId: string) {
  return and(eq(mobilePushTokens.deviceId, deviceId), eq(mobilePushTokens.id, registrationId), sql`exists (
    select 1 from ${hostDeviceKeys} where ${hostDeviceKeys.id} = ${mobilePushTokens.deviceId}
      and ${hostDeviceKeys.userId} = ${userId} and ${hostDeviceKeys.expiresAt} > now()
  )`);
}

export async function mobilePushSettings(db: Db, userId: string, deviceId: string, registrationId: string) {
  const [settings] = await db.select(settingsFields).from(mobilePushTokens).where(settingsScope(userId, deviceId, registrationId));
  return settings;
}

export async function updateMobilePushSettings(db: Db, userId: string, deviceId: string, registrationId: string, patch: MobilePushSettingsPatch) {
  const [settings] = await db.update(mobilePushTokens).set(patch).where(settingsScope(userId, deviceId, registrationId)).returning(settingsFields);
  return settings;
}

export async function updateMobilePushDelivery(db: Db, userId: string, deviceId: string, registrationId: string, androidHeadless: boolean) {
  const [row] = await db.update(mobilePushTokens).set({ androidHeadless }).where(settingsScope(userId, deviceId, registrationId))
    .returning({ id: mobilePushTokens.id });
  return row?.id;
}

export async function registerMobilePush(db: Db, userId: string, deviceId: string, token: string): Promise<string | undefined> {
  return db.transaction(async (tx) => {
    // Serialize claims on the same Expo installation across device keys.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('ownbot.mobile.push.registration', 0))`);
    const [device] = await tx.select({ id: hostDeviceKeys.id }).from(hostDeviceKeys).where(and(
      eq(hostDeviceKeys.id, deviceId), eq(hostDeviceKeys.userId, userId), gt(hostDeviceKeys.expiresAt, sql`now()`),
    )).for("update");
    if (!device) return undefined;
    const [current] = await tx.select({ id: mobilePushTokens.id, deviceId: mobilePushTokens.deviceId }).from(mobilePushTokens)
      .where(eq(mobilePushTokens.token, token)).for("update");
    if (current?.deviceId === deviceId) return current.id;
    const [previous] = await tx.delete(mobilePushTokens).where(deviceScope(userId, deviceId)).returning(settingsFields);
    // Re-pairing after offline sign-out must stop alerts to the earlier device key.
    if (current) await tx.delete(mobilePushTokens).where(eq(mobilePushTokens.id, current.id));
    const [row] = await tx.insert(mobilePushTokens).values({ ...previous, deviceId, token }).returning({ id: mobilePushTokens.id });
    return row!.id;
  });
}

export async function unregisterMobilePush(db: Db, userId: string, deviceId: string): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.select({ id: hostDeviceKeys.id }).from(hostDeviceKeys)
      .where(and(eq(hostDeviceKeys.id, deviceId), eq(hostDeviceKeys.userId, userId))).for("update");
    await tx.delete(mobilePushTokens).where(deviceScope(userId, deviceId));
  });
}

type PushEvent = typeof mobilePushEvents.$inferSelect;

export async function stageMobilePush(tx: DbTransaction, input: Pick<PushEvent, "userId" | "threadId" | "subjectId" | "kind">): Promise<void> {
  if (!mobilePushEnabled()) return;
  const tokens = await tx.select({ id: mobilePushTokens.id }).from(mobilePushTokens)
    .innerJoin(hostDeviceKeys, eq(hostDeviceKeys.id, mobilePushTokens.deviceId))
    .where(and(eq(hostDeviceKeys.userId, input.userId), gt(hostDeviceKeys.expiresAt, sql`now()`), mobilePushTokens[MOBILE_PUSH_CHANNELS[input.kind]]))
    .for("key share", { of: mobilePushTokens });
  if (!tokens.length) return;
  // Skip rows another finishing run is already removing.
  await tx.delete(mobilePushEvents).where(inArray(mobilePushEvents.id, tx.select({ id: mobilePushEvents.id }).from(mobilePushEvents)
    .where(and(eq(mobilePushEvents.userId, input.userId), lt(mobilePushEvents.createdAt, later(-EVENT_RETENTION)))).for("update", { skipLocked: true })));
  const [event] = await tx.insert(mobilePushEvents).values(input).onConflictDoNothing().returning({ id: mobilePushEvents.id });
  if (!event) return;
  await tx.insert(mobilePushDeliveries).values(tokens.map(({ id }) => ({ eventId: event.id, tokenId: id })));
  await stageBackgroundJob(tx, { job: { name: "push.send", payload: { userId: input.userId, eventId: event.id } }, availableAt: new Date(), maxAttempts: MAX_ATTEMPTS });
}

async function currentPushEvent(tx: DbTransaction, userId: string, eventId: string) {
  const [event] = await tx.select({ threadId: mobilePushEvents.threadId, kind: mobilePushEvents.kind, subjectId: mobilePushEvents.subjectId,
    groupId: channelBotThreads.channelId,
    taskId: tasks.id,
    groupMessageId: channelTasks.resultMessageId,
    failed: sql<boolean>`exists (select 1 from ${runs} where ${runs.id} = ${mobilePushEvents.subjectId}
      and ${runs.threadId} = ${mobilePushEvents.threadId} and ${runs.status} = 'failed')` }).from(mobilePushEvents)
    .innerJoin(threads, and(eq(threads.id, mobilePushEvents.threadId), eq(threads.userId, userId)))
    .innerJoin(bots, eq(bots.id, threads.botId))
    .leftJoin(tasks, and(eq(tasks.executionThreadId, threads.id), eq(tasks.userId, threads.userId)))
    .leftJoin(channelBotThreads, and(eq(channelBotThreads.threadId, threads.id), eq(channelBotThreads.userId, threads.userId)))
    .leftJoin(channels, and(eq(channels.id, channelBotThreads.channelId), eq(channels.userId, channelBotThreads.userId)))
    .leftJoin(channelTasks, and(eq(channelTasks.userId, threads.userId), eq(channelTasks.channelId, channelBotThreads.channelId),
      eq(channelTasks.executionThreadId, threads.id), eq(channelTasks.runId, mobilePushEvents.subjectId)))
    .where(and(eq(mobilePushEvents.id, eventId), eq(mobilePushEvents.userId, userId),
      gt(mobilePushEvents.createdAt, later(-EVENT_LIFETIME)), isNull(threads.archivedAt), isNull(bots.archivedAt), isNull(channels.archivedAt), isNull(tasks.archivedAt), botAccessCondition(userId),
      sql`case when ${mobilePushEvents.kind} = 'task_review' then ${tasks.state} = 'review' and ${mobilePushEvents.subjectId} = (
        select ${taskUpdates.id} from ${taskUpdates} where ${taskUpdates.userId} = ${userId} and ${taskUpdates.taskId} = ${tasks.id}
        and ${taskUpdates.kind} = 'proposed_done' order by ${taskUpdates.createdAt} desc, ${taskUpdates.id} desc limit 1
      ) when ${mobilePushEvents.kind} = 'waiting' then (${tasks.id} is null or ${tasks.state} = 'open') and (exists (
        select 1 from ${runInterrupts} where ${runInterrupts.id} = ${mobilePushEvents.subjectId}
        and ${runInterrupts.threadId} = ${threads.id} and ${runInterrupts.userId} = ${userId}
        and ${runInterrupts.status} = 'pending' and ${runInterrupts.expiresAt} > clock_timestamp()
      ) or exists (select 1 from ${botWaits} where ${botWaits.userId} = ${userId} and ${botWaits.id} = ${mobilePushEvents.subjectId}
        and ${botWaits.requestThreadId} = ${threads.id})) else (${tasks.id} is null or ${tasks.state} = 'open') and exists (
        select 1 from ${runs} where ${runs.id} = ${mobilePushEvents.subjectId} and ${runs.threadId} = ${threads.id}
        and (${runs.status} = 'failed' or (${runs.status} = 'completed' and (${mobilePushEvents.kind} = 'routine' or ${channelTasks.resultMessageId} is not null or exists (
            select 1 from ${messages} where ${messages.threadId} = ${threads.id} and ${messages.runId} = ${runs.id}
            and ${messages.role} = 'assistant' and ${notSetupMessage(messages.content)}
          ))))
      ) end`,
    ));
  return event;
}

export async function claimMobilePush(db: Db, scope: { userId: string; eventId: string }, receipt: JobReceipt, enabled: boolean) {
  return db.transaction(async (tx) => {
    if (!await lockCurrentBackgroundJob(tx, receipt)) return;
    const { eventId, userId } = scope;
    const event = enabled ? await currentPushEvent(tx, userId, eventId) : undefined;
    const eventScope = eq(mobilePushDeliveries.eventId, eventId);
    // An abandoned send may already have reached Expo. Discard its ambiguous attempt.
    await tx.delete(mobilePushDeliveries).where(and(eventScope, isNotNull(mobilePushDeliveries.batchId), isNull(mobilePushDeliveries.ticketId)));
    const targets = event ? await tx.select({ id: mobilePushDeliveries.id, tokenId: mobilePushTokens.id, token: mobilePushTokens.token,
      androidHeadless: mobilePushTokens.androidHeadless })
      .from(mobilePushDeliveries).innerJoin(mobilePushTokens, eq(mobilePushTokens.id, mobilePushDeliveries.tokenId))
      .innerJoin(hostDeviceKeys, eq(hostDeviceKeys.id, mobilePushTokens.deviceId))
      .where(and(eventScope, isNull(mobilePushDeliveries.batchId), eq(hostDeviceKeys.userId, userId), gt(hostDeviceKeys.expiresAt, sql`now()`),
        mobilePushTokens[MOBILE_PUSH_CHANNELS[event.kind]]))
      .orderBy(mobilePushDeliveries.id).limit(SEND_LIMIT).for("update", { of: mobilePushDeliveries }) : [];
    if (!event || !targets.length) {
      await tx.delete(mobilePushDeliveries).where(and(eventScope, isNull(mobilePushDeliveries.ticketId)));
      await retireBackgroundJob(tx, receipt);
      return;
    }
    const batchId = crypto.randomUUID();
    await tx.update(mobilePushDeliveries).set({ batchId, attempts: sql`${mobilePushDeliveries.attempts} + 1` })
      .where(and(eventScope, inArray(mobilePushDeliveries.id, targets.map(({ id }) => id))));
    const [badge] = await tx.select({ unread: count() }).from(threads).innerJoin(bots, eq(bots.id, threads.botId))
      .where(and(eq(threads.userId, userId), isNull(threads.archivedAt), isNull(bots.archivedAt), botAccessCondition(userId), channelThreadGuard(), unreadThread));
    const unread = badge!.unread + await countUnreadChannels(tx, userId);
    await deferBackgroundJob(tx, receipt, later(60_000));
    return { ...event, unread, batchId, targets, receipt: { ...receipt, revision: receipt.revision + 1 } };
  });
}

export type MobilePushResult = { ticketId: string } | "done" | "invalid" | "retry";

export async function settleMobilePush(db: Db, scope: { userId: string; eventId: string; batchId: string }, receipt: JobReceipt,
  results: { id: string; result: MobilePushResult }[]): Promise<void> {
  await db.transaction(async (tx) => {
    const current = await lockCurrentBackgroundJob(tx, receipt);
    const batch = and(eq(mobilePushDeliveries.eventId, scope.eventId), eq(mobilePushDeliveries.batchId, scope.batchId));
    const invalid = results.filter(({ result }) => result === "invalid").map(({ id }) => id);
    if (invalid.length) await deleteInvalidTokens(tx, scope.userId, batch, invalid);
    let hasTickets = false;
    let backoff = 0;
    for (const { id, result } of results) {
      const row = and(batch, eq(mobilePushDeliveries.id, id));
      if (typeof result === "object") {
        const saved = await tx.update(mobilePushDeliveries).set({ ticketId: result.ticketId, attempts: 0 }).where(row).returning({ id: mobilePushDeliveries.id });
        hasTickets ||= saved.length > 0;
        continue;
      }
      if (result === "retry" && current) {
        const [retry] = await tx.update(mobilePushDeliveries).set({ batchId: null }).where(and(row, lt(mobilePushDeliveries.attempts, MAX_ATTEMPTS)))
          .returning({ attempts: mobilePushDeliveries.attempts });
        if (retry) backoff = Math.max(backoff, 5_000 * 2 ** (retry.attempts - 1));
      }
      await tx.delete(mobilePushDeliveries).where(row);
    }
    if (hasTickets) await stageBackgroundJob(tx, { job: { name: "push.receipt", payload: { userId: scope.userId, batchId: scope.batchId } }, availableAt: later(RECEIPT_DELAY), maxAttempts: MAX_ATTEMPTS });
    if (!current) return;
    const [pending] = await tx.select({ id: mobilePushDeliveries.id }).from(mobilePushDeliveries)
      .where(and(eq(mobilePushDeliveries.eventId, scope.eventId), isNull(mobilePushDeliveries.batchId))).limit(1);
    if (pending) await deferBackgroundJob(tx, receipt, later(backoff));
    else await retireBackgroundJob(tx, receipt);
  });
}

function receiptScope(scope: { userId: string; batchId: string }) {
  return and(eq(mobilePushDeliveries.batchId, scope.batchId), isNotNull(mobilePushDeliveries.ticketId),
    sql`exists (select 1 from ${mobilePushEvents} where ${mobilePushEvents.id} = ${mobilePushDeliveries.eventId} and ${mobilePushEvents.userId} = ${scope.userId})`);
}

export async function mobilePushReceiptTargets(db: Db, scope: { userId: string; batchId: string }) {
  return db.select({ id: mobilePushDeliveries.id, ticketId: sql<string>`${mobilePushDeliveries.ticketId}` })
    .from(mobilePushDeliveries).where(receiptScope(scope)).limit(SEND_LIMIT);
}

async function deleteInvalidTokens(tx: DbTransaction, userId: string, batch: ReturnType<typeof and>, ids: string[]) {
  await tx.delete(mobilePushTokens).where(and(tokenOwner(userId), inArray(mobilePushTokens.id,
    tx.select({ id: mobilePushDeliveries.tokenId }).from(mobilePushDeliveries).where(and(batch, inArray(mobilePushDeliveries.id, ids))),
  )));
}

export async function settleMobilePushReceipts(db: Db, scope: { userId: string; batchId: string }, receipt: JobReceipt,
  results: { id: string; result: Exclude<MobilePushResult, object> }[]): Promise<void> {
  await db.transaction(async (tx) => {
    if (!await lockCurrentBackgroundJob(tx, receipt)) return;
    const batch = receiptScope(scope);
    const invalid = results.filter(({ result }) => result === "invalid").map(({ id }) => id);
    const retry = results.filter(({ result }) => result === "retry").map(({ id }) => id);
    if (invalid.length) await deleteInvalidTokens(tx, scope.userId, batch, invalid);
    const pending = retry.length ? await tx.update(mobilePushDeliveries).set({ attempts: sql`${mobilePushDeliveries.attempts} + 1` })
      .where(and(batch, inArray(mobilePushDeliveries.id, retry), lt(mobilePushDeliveries.attempts, MAX_ATTEMPTS - 1)))
      .returning({ id: mobilePushDeliveries.id }) : [];
    const keep = pending.map(({ id }) => id);
    await tx.delete(mobilePushDeliveries).where(and(batch, keep.length ? notInArray(mobilePushDeliveries.id, keep) : undefined));
    if (keep.length) await deferBackgroundJob(tx, receipt, later(5 * 60_000));
    else await retireBackgroundJob(tx, receipt);
  });
}

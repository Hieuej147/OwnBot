import { completionAfter } from "@ownbot/contracts";
import { and, desc, eq, inArray, or, sql } from "drizzle-orm";
import { ROUTINE_OUTCOME_CHANNEL, publishChanges, type Db, type DbTransaction } from "../client.ts";
import { botIntegrations, jobOutbox, messages, messagingBindings, messagingDeliveries, messagingInbound, messagingRunOrigins, messageSearchText, routineNotifications, runs, scheduleFires, schedules, threads, workerHeartbeats } from "../schema.ts";
import { readyWorkerCountSql } from "../worker-health.ts";
import { stageBackgroundJob } from "./job-outbox.ts";
import { stageMobilePush } from "./mobile-push.ts";
import { readHostDrain } from "./host-drain.ts";

// Approval continuations retain their original task; the occurrence ledger keeps the first run.
const matchesRoutineRun = () => and(sql`${runs.threadId} = coalesce(${scheduleFires.runThreadId}, ${schedules.threadId})`, or(eq(runs.id, scheduleFires.runId), sql`${runs.taskId} is not null and ${runs.taskId} = (select source_run.task_id from ${runs} as source_run where source_run.thread_id = coalesce(${scheduleFires.runThreadId}, ${schedules.threadId}) and source_run.id = ${scheduleFires.runId})`));

/** A wakeup only. The worker still reconciles outcomes from committed rows. */
export async function notifyRoutineOutcome(tx: DbTransaction): Promise<void> {
  await tx.execute(sql`select pg_notify(${ROUTINE_OUTCOME_CHANNEL}, '')`);
}


export async function validNotificationBindings(tx: DbTransaction, userId: string, botId: string, ids: readonly string[]): Promise<boolean> {
  if (!ids.length) return true;
  const rows = await tx.select({ id: messagingBindings.id }).from(messagingBindings).innerJoin(botIntegrations, and(eq(botIntegrations.id, messagingBindings.integrationId), eq(botIntegrations.userId, userId), eq(botIntegrations.botId, botId), eq(botIntegrations.enabled, true), sql`${botIntegrations.secretId} is not null`))
    .where(and(eq(messagingBindings.userId, userId), inArray(messagingBindings.id, [...ids]), eq(messagingBindings.enabled, true), eq(messagingBindings.replyEnabled, true)));
  return rows.length === new Set(ids).size;
}

/** At most 100 distinct owned run outcomes. The notification/outbox transaction is the cursor. */
export async function reconcileRoutineNotifications(db: Db, digestUtcHour = 8) {
  const finished = sql`coalesce(${runs.finishedAt}, ${runs.createdAt})`;
  const todayDigest = sql`date_trunc('day', ${finished}, 'UTC') + ${digestUtcHour} * interval '1 hour'`;
  const digestAt = sql`case when ${runs.status} = 'completed' and ${runs.routineOutcome}->>'urgency' = 'digest' then
    case when ${finished} <= ${todayDigest} then ${todayDigest} else ${todayDigest} + interval '1 day' end end`
    .mapWith((value: string | null) => value === null ? null : new Date(value));
  const candidates = await db.selectDistinct({ userId: scheduleFires.userId, threadId: runs.threadId, runId: runs.id, outcome: runs.status, botId: schedules.botId,
    digestAt,
    completion: sql<"proposed_done" | null>`case when ${runs.status} = 'completed' and ${runs.routineOutcome}->>'proposeDone' = 'true'
      then ${completionAfter("open", "bot_proposes")} end`,
    summary: sql<string | null>`case when ${runs.status} = 'completed' then ${runs.routineOutcome}->>'summary' end` }).from(scheduleFires)
    .innerJoin(schedules, and(eq(schedules.id, scheduleFires.scheduleId), eq(schedules.userId, scheduleFires.userId), eq(schedules.notify, true)))
    .innerJoin(runs, matchesRoutineRun())
    .innerJoin(threads, and(eq(threads.id, runs.threadId), eq(threads.userId, scheduleFires.userId), eq(threads.botId, schedules.botId)))
    .where(and(inArray(runs.status, ["completed", "failed", "cancelled", "waiting_input", "waiting_takeover"]), sql`coalesce(${runs.finishedAt}, ${runs.createdAt}) >= ${schedules.notifyAfter}`,
      sql`not (${runs.status} = 'completed' and coalesce(${runs.routineOutcome}->>'notify' = 'false' or ${runs.routineOutcome}->>'urgency' = 'none', false))`,
      sql`(${digestAt} is null or ${digestAt} <= clock_timestamp())`,
      sql`not exists (select 1 from ${routineNotifications} where ${routineNotifications.userId} = ${scheduleFires.userId} and ${routineNotifications.threadId} = ${runs.threadId} and ${routineNotifications.runId} = ${runs.id} and ${routineNotifications.outcome} = ${runs.status})`))
    .orderBy(scheduleFires.userId, runs.threadId, runs.id).limit(100);
  for (const { summary, digestAt, completion, ...scope } of candidates) await db.transaction(async (tx) => {
    const links = await tx.select({ routine: schedules }).from(scheduleFires).innerJoin(schedules, and(eq(schedules.id, scheduleFires.scheduleId), eq(schedules.userId, scope.userId), eq(schedules.notify, true)))
      .innerJoin(runs, matchesRoutineRun())
      .where(and(eq(scheduleFires.userId, scope.userId), eq(runs.id, scope.runId), eq(runs.threadId, scope.threadId), sql`coalesce(${runs.finishedAt}, ${runs.createdAt}) >= ${schedules.notifyAfter}`)).orderBy(schedules.id).limit(5);
    if (!links.length) return;
    const title = `${links.map(({ routine }) => routine.name).join(", ")}: ${scope.outcome}`.slice(0, 1024);
    const text = sql`trim(${messages.content}->>'text')`;
    const fallback = sql`coalesce(nullif(${text}, ''), nullif(trim(${messageSearchText(messages.content)}), ''))`;
    const [reply] = await tx.select({ preview: sql<string>`left(${fallback}, 180)` }).from(messages)
      .innerJoin(threads, and(eq(threads.id, messages.threadId), eq(threads.userId, scope.userId)))
      .where(and(eq(messages.threadId, scope.threadId), eq(messages.runId, scope.runId), eq(messages.role, "assistant"), sql`${fallback} is not null`))
      .orderBy(sql`case when ${text} <> '' then 0 else 1 end`, desc(messages.createdAt), desc(messages.id)).limit(1);
    const preview = summary?.slice(0, 180) ?? reply?.preview ?? "";
    if (digestAt) {
      await addToRoutineDigest(tx, { ...scope, title, preview }, digestAt);
      return;
    }
    const [notification] = await tx.insert(routineNotifications).values({ ...scope, title, preview, completion }).onConflictDoNothing().returning();
    if (!notification) return;
    if (completion) await publishChanges(tx, [{ userIds: [scope.userId], change: { topic: "thread", id: scope.threadId } }]);
    if (scope.outcome === "completed" && !preview) return;
    const bindingIds = [...new Set(links.flatMap(({ routine }) => routine.notificationBindingIds))];
    let skipped = 0;
    for (const bindingId of bindingIds) {
      if (!await validNotificationBindings(tx, scope.userId, scope.botId, [bindingId])) { skipped++; continue; }
      const [mirror] = await tx.select({ id: messagingInbound.id }).from(messagingRunOrigins).innerJoin(messagingInbound, and(eq(messagingInbound.id, messagingRunOrigins.inboundId), eq(messagingInbound.userId, scope.userId), eq(messagingInbound.bindingId, bindingId)))
        .where(and(eq(messagingRunOrigins.userId, scope.userId), eq(messagingRunOrigins.threadId, scope.threadId), eq(messagingRunOrigins.runId, scope.runId)));
      if (mirror) continue;
      const [target] = await tx.select({ source: messagingInbound }).from(messagingInbound)
        .innerJoin(messagingBindings, and(eq(messagingBindings.id, messagingInbound.bindingId), eq(messagingBindings.userId, scope.userId), eq(messagingBindings.revision, messagingInbound.bindingRevision)))
        .innerJoin(botIntegrations, and(eq(botIntegrations.id, messagingInbound.integrationId), eq(botIntegrations.userId, scope.userId), eq(botIntegrations.botId, scope.botId), eq(botIntegrations.revision, messagingInbound.integrationRevision)))
        .where(and(eq(messagingInbound.userId, scope.userId), eq(messagingInbound.bindingId, bindingId))).orderBy(desc(messagingInbound.createdAt), desc(messagingInbound.id)).limit(1);
      if (!target) { skipped++; continue; }
      const [delivery] = await tx.insert(messagingDeliveries).values({ userId: scope.userId, threadId: scope.threadId, runId: scope.runId, inboundId: target.source.id, outcome: scope.outcome, text: preview ? `${title}\n${preview}` : title }).onConflictDoNothing().returning();
      if (delivery) await stageBackgroundJob(tx, { job: { name: "messaging.deliver", payload: { userId: scope.userId, deliveryId: delivery.id } }, availableAt: delivery.availableAt });
    }
    if (skipped) await tx.update(routineNotifications).set({ externalSkipped: skipped }).where(and(eq(routineNotifications.userId, scope.userId), eq(routineNotifications.id, notification.id)));
  });
}

type RoutineNotice = Pick<typeof routineNotifications.$inferInsert, "userId" | "botId" | "threadId" | "runId" | "outcome" | "title" | "preview">;

async function addToRoutineDigest(tx: DbTransaction, notice: RoutineNotice, digestAt: Date) {
  const scope = `ownbot.routine.digest:${notice.userId}:${notice.botId}:${digestAt.toISOString()}`;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${scope}::text, 0))`);
  const [digest] = await tx.select({ id: routineNotifications.id }).from(routineNotifications)
    .where(and(eq(routineNotifications.userId, notice.userId), eq(routineNotifications.botId, notice.botId),
      eq(routineNotifications.digestAt, digestAt), eq(routineNotifications.digestMember, false)));
  const line = notice.preview ? `${notice.title}\n${notice.preview}` : notice.title;
  if (!digest) {
    const [added] = await tx.insert(routineNotifications)
      .values({ ...notice, digestAt, title: "Routine digest", preview: line }).onConflictDoNothing().returning({ id: routineNotifications.id });
    if (added) await stageMobilePush(tx, { userId: notice.userId, threadId: notice.threadId, subjectId: notice.runId, kind: "routine" });
    return;
  }
  const [member] = await tx.insert(routineNotifications).values({ ...notice, digestAt, digestMember: true })
    .onConflictDoNothing().returning({ id: routineNotifications.id });
  if (member) await tx.update(routineNotifications)
    .set({ preview: sql`left(${routineNotifications.preview} || E'\\n\\n' || ${line}, 4000)`, read: false })
    .where(and(eq(routineNotifications.id, digest.id), eq(routineNotifications.userId, notice.userId)));
}

export async function listRoutineNotifications(db: Db, input: { userId: string; botId?: string; limit: number; cursor?: string; completion?: "proposed_done" }) {
  const visible = and(eq(routineNotifications.userId, input.userId), eq(routineNotifications.digestMember, false),
    input.botId ? eq(routineNotifications.botId, input.botId) : undefined,
    input.completion ? eq(routineNotifications.completion, input.completion) : undefined);
  const rows = await db.select().from(routineNotifications).where(and(visible, input.cursor ? sql`(${routineNotifications.createdAt}, ${routineNotifications.id}) < (select created_at, id from ${routineNotifications} where id = ${input.cursor} and ${visible})` : undefined)).orderBy(desc(routineNotifications.createdAt), desc(routineNotifications.id)).limit(input.limit + 1);
  const [unread] = await db.select({ count: sql<number>`count(*)::int` }).from(routineNotifications).where(and(visible, eq(routineNotifications.read, false)));
  return { notifications: rows.slice(0, input.limit).map((row) => ({ id: row.id, botId: row.botId, threadId: row.threadId, runId: row.runId, title: row.title, preview: row.preview, outcome: row.outcome, read: row.read, externalSkipped: row.externalSkipped, completion: row.completion ?? undefined, createdAt: row.createdAt.toISOString() })), unread: unread!.count, nextCursor: rows.length > input.limit ? rows[input.limit - 1]!.id : null };
}
export async function markRoutineNotification(db: Db, userId: string, id: string, read: boolean): Promise<boolean> {
  return (await db.update(routineNotifications).set({ read }).where(and(eq(routineNotifications.userId, userId),
    eq(routineNotifications.digestMember, false), eq(routineNotifications.id, id))).returning({ id: routineNotifications.id })).length > 0;
}

export async function confirmRoutineCompletion(db: Db, userId: string, id: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    const scope = and(eq(routineNotifications.userId, userId), eq(routineNotifications.id, id));
    const [updated] = await tx.update(routineNotifications).set({ completion: completionAfter("proposed_done", "person_confirms"), read: true })
      .where(and(scope, eq(routineNotifications.completion, "proposed_done"))).returning({ threadId: routineNotifications.threadId });
    if (updated) {
      await publishChanges(tx, [{ userIds: [userId], change: { topic: "thread", id: updated.threadId } }]);
      return true;
    }
    const [confirmed] = await tx.select({ id: routineNotifications.id }).from(routineNotifications)
      .where(and(scope, eq(routineNotifications.completion, "done")));
    return Boolean(confirmed);
  });
}
export async function heartbeatWorker(db: Db, id: string, ready: boolean) {
  await db.insert(workerHeartbeats).values({ id, ready }).onConflictDoUpdate({ target: workerHeartbeats.id, set: { ready, heartbeatAt: sql`clock_timestamp()` } });
  await db.delete(workerHeartbeats).where(sql`${workerHeartbeats.heartbeatAt} < clock_timestamp() - interval '1 day'`);
}
export async function countReadyWorkers(db: Db): Promise<number> {
  const [workers] = await db.execute<{ n: number }>(sql.raw(readyWorkerCountSql));
  return workers!.n;
}
export async function readWorkerStatus(db: Db, userId: string) {
  const workers = await countReadyWorkers(db);
  const [queued] = await db.select({ n: sql<number>`count(*)::int` }).from(runs).innerJoin(threads, and(eq(threads.id, runs.threadId), eq(threads.userId, userId))).where(inArray(runs.status, ["queued", "leased"]));
  const [unpublished] = await db.select({ n: sql<number>`count(*)::int` }).from(jobOutbox).where(and(eq(jobOutbox.userId, userId), eq(jobOutbox.operation, "enqueue"), sql`${jobOutbox.publishedRevision} is distinct from ${jobOutbox.revision}`));
  const [deliveries] = await db.select({ pending: sql<number>`count(*) filter (where ${messagingDeliveries.status} in ('pending','sending'))::int`, uncertain: sql<number>`count(*) filter (where ${messagingDeliveries.status} = 'uncertain')::int` }).from(messagingDeliveries).where(eq(messagingDeliveries.userId, userId));
  const drain = await readHostDrain(db);
  return { ready: workers > 0, workers, queued: queued!.n, unpublished: unpublished!.n, pendingDeliveries: deliveries!.pending, uncertainDeliveries: deliveries!.uncertain, ...(drain && { draining: drain.reason }) };
}

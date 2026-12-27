import { getThreadTask } from "./task-activity.ts";
import { lockActorAccess } from "./actor-access.ts";
import { insertEvents } from "./events.ts";
import { lockThreadForWrite } from "./threads.ts";
import { validNotificationBindings } from "./notifications.ts";
import { and, desc, eq, inArray, isNull, lte, ne, or, sql } from "drizzle-orm";
import type { Db, DbTransaction } from "../client.ts";
import { queueRoutineExecution } from "./execution-intents.ts";
import { eligibleMembers, postRoutineRequest } from "./channel-sends.ts";
import { executionThread } from "./channel-tasks.ts";
import type { BackgroundJob, JobReceipt } from "@ownbot/contracts";
import { lockCurrentBackgroundJob, retireBackgroundJob } from "./job-outbox.ts";
import { channels, messagingInbound, messagingRunOrigins, backgroundJobs, botHookDeliveries, botIntegrations, bots, jobOutbox, routineTasks, runInterrupts, runs, scheduleCoalesces, scheduleFires, schedules, threads, users } from "../schema.ts";
import { activeBotAccessCondition, botHookActorCondition, hasActiveBotAccess } from "./host-access.ts";
import { cancelRoutineFires, pauseRoutines, recordRoutineChange, stageWakeup } from "./routine-pauses.ts";
import { publishThreadChanges } from "./thread-changes.ts";

export type ScheduleRow = typeof schedules.$inferSelect;
type Fields = Pick<ScheduleRow, "channelId" | "name" | "cron" | "timezone" | "prompt" | "nextRunAt" | "triggers" | "modelId" | "thinkingLevel" | "webhookEnabled" | "githubEnabled" | "messageProvider" | "notify" | "notificationBindingIds">;

/** Bounded backfill of desired wakeups; normal edits stage them in the business transaction. */
export async function repairRoutineWakeups(db: Db): Promise<void> {
  await db.transaction(async (tx) => {
    const rows = await tx.select().from(schedules).where(and(eq(schedules.enabled, true), sql`${schedules.nextRunAt} is not null`, sql`not exists (select 1 from ${jobOutbox} where ${jobOutbox.userId} = ${schedules.userId} and ${jobOutbox.key} = ${schedules.userId}::text || ':routine.wakeup:' || ${schedules.id}::text)`)).orderBy(schedules.nextRunAt, schedules.id).limit(100).for("update", { skipLocked: true });
    for (const row of rows) await stageWakeup(tx, row);
  });
}

/** Early delivery must restore the exact due time, without admitting a run. */
export async function deferEarlyRoutineWakeup(db: Db, input: { userId: string; routineId: string; scheduledFor: Date }): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(schedules).where(and(eq(schedules.userId, input.userId), eq(schedules.id, input.routineId), eq(schedules.enabled, true), eq(schedules.nextRunAt, input.scheduledFor), sql`${schedules.nextRunAt} > clock_timestamp()`)).for("update");
    if (!row) return false;
    await stageWakeup(tx, row);
    return true;
  });
}

/** The database's clock, which the worker's due times and leases also read. */
export async function databaseNow(db: Db | DbTransaction): Promise<Date> {
  const [time] = await db.execute<{ now: Date }>(sql`select clock_timestamp() as now`);
  return new Date(time!.now);
}

export async function setAccountTimezone(db: Db, userId: string, timezone: string) {
  await db.update(users).set({ timezone }).where(eq(users.id, userId));
}

export async function adoptAccountTimezone(db: Db, userId: string, timezone: string): Promise<string> {
  await db.update(users).set({ timezone }).where(and(eq(users.id, userId), isNull(users.timezone)));
  return accountTimezone(db, userId);
}

export async function storedAccountTimezone(db: Db, userId: string): Promise<string | null> {
  const [account] = await db.select({ timezone: users.timezone }).from(users).where(eq(users.id, userId));
  return account?.timezone ?? null;
}

export async function accountTimezone(db: Db, userId: string): Promise<string> {
  return (await storedAccountTimezone(db, userId)) ?? "UTC";
}

/** Group routines share execution threads with unrelated group work. */
export async function hasThreadRoutine(db: Db, scope: { userId: string; threadId: string }): Promise<boolean> {
  const [row] = await db.select({ id: schedules.id }).from(schedules)
    .where(and(eq(schedules.userId, scope.userId), eq(schedules.threadId, scope.threadId), isNull(schedules.channelId))).limit(1);
  return row !== undefined;
}

export async function listSchedules(db: Db | DbTransaction, userId: string, botId?: string): Promise<ScheduleRow[]> {
  return db.select().from(schedules).where(and(eq(schedules.userId, userId), botId === undefined ? undefined : eq(schedules.botId, botId)));
}

export async function getOwnedSchedule(db: Db, userId: string, id: string): Promise<ScheduleRow | undefined> {
  const [row] = await db.select().from(schedules).where(and(eq(schedules.userId, userId), eq(schedules.id, id)));
  return row;
}

export async function pauseOwnedSchedule(db: Db, userId: string, id: string): Promise<ScheduleRow | undefined> {
  return db.transaction(async (tx) => {
    const scope = and(eq(schedules.id, id), eq(schedules.userId, userId));
    const [row] = await tx.select().from(schedules).where(scope).for("update");
    if (!row) return undefined;
    const [paused] = await pauseRoutines(tx, scope!, userId, row.pauseReason ?? "disabled");
    await lockThreadForWrite(tx, { userId, threadId: row.threadId });
    await insertEvents(tx, { threadId: row.threadId, events: [{ type: "CUSTOM", payload: { type: "CUSTOM", name: "routine.updated", value: { routineId: row.id, name: row.name, enabled: false } } }] });
    return paused;
  });
}

/** Bounded owner-scoped history; run links are only returned for an owned thread. */
export async function listScheduleFires(db: Db, userId: string, scheduleId: string, offset: number, limit: number, cursor?: string) {
  const [owner] = await db.select({ id: schedules.id, threadId: schedules.threadId }).from(schedules).where(and(eq(schedules.userId, userId), eq(schedules.id, scheduleId)));
  if (!owner) return undefined;
  return db.select({ id: scheduleFires.id, scheduledFor: scheduleFires.scheduledFor, status: scheduleFires.status, reason: scheduleFires.reason, runId: runs.id, threadId: threads.id, runStatus: runs.status, finishedAt: runs.finishedAt })
    .from(scheduleFires)
    .leftJoin(runs, and(eq(runs.id, scheduleFires.runId), sql`${runs.threadId} = coalesce(${scheduleFires.runThreadId}, ${owner.threadId}::uuid)`, sql`${runs.threadId} in (select id from threads where user_id = ${userId})`))
    .leftJoin(threads, and(eq(threads.id, runs.threadId), eq(threads.userId, userId)))
    .where(and(eq(scheduleFires.userId, userId), eq(scheduleFires.scheduleId, scheduleId), cursor ? sql`(${scheduleFires.scheduledFor}, ${scheduleFires.id}) < (select scheduled_for, id from schedule_fires where user_id = ${userId} and schedule_id = ${scheduleId} and id = ${cursor})` : undefined))
    .orderBy(desc(scheduleFires.scheduledFor), desc(scheduleFires.id)).offset(offset).limit(limit);
}

/** A shared delivery belongs to each linked routine. Approval continuations share the source task. */
export async function listRoutineRuns(db: Db, userId: string, id: string, limit: number, cursor?: string) {
  const [routine] = await db.select({ id: schedules.id }).from(schedules).where(and(eq(schedules.userId, userId), eq(schedules.id, id)));
  if (!routine) return undefined;
  const [thread, run] = cursor?.split("/") ?? [];
  return db.execute<{
    fire_id: string; run_id: string; thread_id: string; status: typeof runs.$inferSelect.status;
    scheduled_for: string; started_at: string | null; finished_at: string | null; message_id: string | null; error_frame: unknown;
  }>(sql`with history as (
    select r.thread_id, r.id as run_id, r.status, r.created_at, r.finished_at, f.scheduled_for, f.id as fire_id
    from schedule_fires f join schedules s on s.id = f.schedule_id and s.user_id = f.user_id
    join threads t on t.id = coalesce(f.run_thread_id, s.thread_id) and t.user_id = s.user_id and t.bot_id = s.bot_id
    join runs source on source.thread_id = t.id and source.id = f.run_id
    join runs r on r.thread_id = t.id and (r.id = source.id or r.task_id = source.task_id)
    where f.user_id = ${userId} and f.schedule_id = ${id}
  ), page as (
    select * from history h ${cursor ? sql`where (created_at, thread_id, run_id) < (select created_at, thread_id, run_id from history where thread_id = ${thread} and run_id = ${run})` : sql``}
    order by created_at desc, thread_id desc, run_id desc limit ${limit}
  )
  select p.*, (select e.created_at from events e where e.thread_id = p.thread_id and e.run_id = p.run_id and e.type = 'RUN_STARTED' order by e.seq limit 1) as started_at,
    (select e.payload from events e where e.thread_id = p.thread_id and e.run_id = p.run_id and e.type = 'RUN_ERROR' order by e.seq desc limit 1) as error_frame,
    (select m.id from messages m where m.thread_id = p.thread_id and m.run_id = p.run_id and m.role = 'assistant' and trim(m.content->>'text') <> '' order by m.created_at desc, m.id desc limit 1) as message_id
  from page p order by created_at desc, thread_id desc, run_id desc`);
}

/** The routines a name must differ from: a group's own, or the bot's own outside any group. */
const nameScope = (botId: string, channelId: string | null) => channelId ? eq(schedules.channelId, channelId) : and(eq(schedules.botId, botId), isNull(schedules.channelId));

export async function createSchedule(db: Db | DbTransaction, input: Pick<Fields, "cron" | "timezone" | "prompt" | "nextRunAt"> & Partial<Omit<Fields, "cron" | "timezone" | "prompt" | "nextRunAt">> & { userId: string; botId: string; threadId?: string; enabled?: boolean }): Promise<ScheduleRow | "limit" | "not_found" | "duplicate_name" | "forbidden"> {
  return db.transaction(async (tx) => {
    await tx.select({ id: users.id }).from(users).where(eq(users.id, input.userId)).for("no key update");
    if (!await lockActorAccess(tx, input.userId) || (input.threadId && await getThreadTask(tx, { userId: input.userId, threadId: input.threadId }))) return "not_found";
    const [bot] = await tx.select().from(bots).where(and(eq(bots.id, input.botId), activeBotAccessCondition(input.userId))).for("share");
    if (!bot) return "not_found";
    if (input.webhookEnabled || input.githubEnabled || input.messageProvider) {
      const [manager] = await tx.select({ id: bots.id }).from(bots).where(and(eq(bots.id, bot.id), botHookActorCondition(input.userId)));
      if (!manager) return "forbidden";
    }
    // Each creator names their routines per bot or group. A missing name takes the first free "Routine N".
    const taken = new Set((await tx.select({ name: schedules.name }).from(schedules).where(and(eq(schedules.userId, input.userId), nameScope(bot.id, input.channelId ?? null)))).map((row) => row.name.trim().toLowerCase()));
    let name = input.name;
    if (name === undefined) for (let index = 1; taken.has((name ??= "Routine").toLowerCase()); index++) name = `Routine ${index + 1}`;
    else if (taken.has(name.trim().toLowerCase())) return "duplicate_name";
    if (!await validNotificationBindings(tx, input.userId, input.botId, input.notificationBindingIds ?? [])) return "not_found";
    const [count] = await tx.select({ n: sql<number>`count(*)::int` }).from(schedules).where(and(eq(schedules.userId, input.userId), eq(schedules.botId, bot.id), eq(schedules.enabled, true)));
    if (count!.n >= 50) return "limit";
    // A group routine belongs to a member of an open group; its thread is the member's hidden thread there.
    // Read without the channel lock: dispatch takes the channel lock before the bot's, and this holds the bot's.
    const [channel] = input.channelId ? await tx.select().from(channels).where(and(eq(channels.id, input.channelId), eq(channels.userId, input.userId))) : [];
    if (input.channelId && (!channel || channel.archivedAt || !(await eligibleMembers(tx, channel)).some((member) => member.botId === bot.id))) return "not_found";
    const [thread] = channel ? [await executionThread(tx, channel, bot)] : input.threadId ? await tx.select().from(threads).where(and(eq(threads.id, input.threadId), eq(threads.userId, input.userId), eq(threads.botId, input.botId), sql`${threads.archivedAt} is null`)).for("share") : await tx.insert(threads).values({ userId: input.userId, botId: input.botId }).returning();
    if (!thread) return "not_found";
    const [schedule] = await tx.insert(schedules).values({ ...input, name, threadId: thread.id }).returning();
    await lockThreadForWrite(tx, { userId: input.userId, threadId: thread.id });
    await insertEvents(tx, { threadId: thread.id, events: [{ type: "CUSTOM", payload: { type: "CUSTOM", name: "routine.created", value: { routineId: schedule!.id, name: schedule!.name } } }] });
    await stageWakeup(tx, schedule!);
    await recordRoutineChange(tx, schedule!, input.userId, "routine.created");
    return schedule!;
  });
}

export async function changeSchedule(db: Db, input: { userId: string; id: string; fields: (old: ScheduleRow) => Partial<Fields> & { enabled?: boolean; threadId?: string | null } }): Promise<{ schedule: ScheduleRow; skipped: number; reason: string | null } | "limit" | "duplicate_name" | "pending" | "forbidden" | undefined> {
  return db.transaction(async (tx) => {
    await tx.select({ id: users.id }).from(users).where(eq(users.id, input.userId)).for("no key update");
    const [old] = await tx.select().from(schedules).where(and(eq(schedules.userId, input.userId), eq(schedules.id, input.id))).for("update");
    if (!old || !await lockActorAccess(tx, input.userId) || !await hasActiveBotAccess(tx, { userId: input.userId, botId: old.botId })) return undefined;
    const fields = input.fields(old);
    const targetThreadId = fields.threadId === undefined ? old.threadId : fields.threadId;
    if (targetThreadId && await getThreadTask(tx, { userId: input.userId, threadId: targetThreadId })) return undefined;
    if (fields.webhookEnabled || fields.githubEnabled || fields.messageProvider ||
        (fields.enabled && (old.webhookEnabled || old.githubEnabled || old.messageProvider))) {
      const [manager] = await tx.select({ id: bots.id }).from(bots).where(and(eq(bots.id, old.botId), botHookActorCondition(input.userId)));
      if (!manager) return "forbidden";
    }
    if (fields.name !== undefined && fields.name !== old.name) {
      const [named] = await tx.select({ id: schedules.id }).from(schedules).where(and(nameScope(old.botId, old.channelId), eq(schedules.userId, input.userId), ne(schedules.id, old.id), sql`lower(btrim(${schedules.name})) = lower(btrim(${fields.name}))`));
      if (named) return "duplicate_name";
    }
    if (fields.enabled && !old.enabled) {
      const [count] = await tx.select({ n: sql<number>`count(*)::int` }).from(schedules).where(and(eq(schedules.userId, input.userId), eq(schedules.botId, old.botId), eq(schedules.enabled, true)));
      if (count!.n >= 50) return "limit";
    }
    if (fields.threadId !== undefined && fields.threadId !== old.threadId) {
      const [existingTarget] = fields.threadId === null ? [{ id: null }] : await tx.select({ id: threads.id }).from(threads).where(and(eq(threads.userId, input.userId), eq(threads.botId, old.botId), eq(threads.id, fields.threadId), sql`${threads.archivedAt} is null`)).for("share");
      if (!existingTarget) return undefined;
      // Accepted deliveries keep their original target; do not retarget a waiting fire.
      const [pending] = await tx.select({ id: scheduleFires.id }).from(scheduleFires).where(and(eq(scheduleFires.userId, input.userId), eq(scheduleFires.scheduleId, old.id), eq(scheduleFires.status, "pending"))).limit(1);
      if (pending) return "pending";
      if (existingTarget.id !== null) fields.threadId = existingTarget.id;
      else {
        const [target] = await tx.insert(threads).values({ userId: input.userId, botId: old.botId }).returning({ id: threads.id });
        fields.threadId = target!.id;
      }
    }
    if (fields.notificationBindingIds !== undefined && !await validNotificationBindings(tx, input.userId, old.botId, fields.notificationBindingIds)) return undefined;
    const reason = fields.enabled === false ? "disabled" : null;
    const [row] = await tx.update(schedules).set({ ...fields, ...(fields.enabled !== undefined ? { pauseReason: reason } : {}), ...(fields.notify === true && !old.notify ? { notifyAfter: sql`clock_timestamp()` } : {}), threadId: fields.threadId ?? old.threadId, updatedAt: sql`now()` }).where(and(eq(schedules.userId, input.userId), eq(schedules.id, input.id))).returning();
    await lockThreadForWrite(tx, { userId: input.userId, threadId: row!.threadId });
    await insertEvents(tx, { threadId: row!.threadId, events: [{ type: "CUSTOM", payload: { type: "CUSTOM", name: "routine.updated", value: { routineId: row!.id, name: row!.name, enabled: row!.enabled } } }] });
    await stageWakeup(tx, row!);
    await recordRoutineChange(tx, row!, input.userId, reason ? "routine.paused" : "routine.updated", reason ?? undefined);
    // Timing changes keep accepted runs. Disabling cancels every unstarted occurrence.
    const skipped = reason === null ? 0 : await cancelRoutineFires(tx, old, reason);
    const revokedProviders = [fields.webhookEnabled === false && old.webhookEnabled ? "webhook" : null, fields.githubEnabled === false && old.githubEnabled ? "github" : null].filter((value): value is string => value !== null);
    if (reason === null && revokedProviders.length > 0) {
      await tx.update(runs).set({ stopRequestedAt: sql`clock_timestamp()` }).where(and(eq(runs.status, "queued"), sql`exists (select 1 from ${scheduleFires} where ${scheduleFires.userId} = ${input.userId} and ${scheduleFires.scheduleId} = ${input.id} and ${scheduleFires.runThreadId} = ${runs.threadId} and ${scheduleFires.runId} = ${runs.id})`, sql`exists (select 1 from ${botHookDeliveries} inner join ${botIntegrations} on ${botIntegrations.id} = ${botHookDeliveries.integrationId} where ${botHookDeliveries.userId} = ${input.userId} and ${botHookDeliveries.taskId} = ${runs.taskId} and ${botIntegrations.provider} in (${sql.join(revokedProviders.map((provider) => sql`${provider}`), sql`, `)}))`));
    }
    if (fields.messageProvider !== undefined && fields.messageProvider !== old.messageProvider && old.messageProvider) {
      await tx.update(runs).set({ stopRequestedAt: sql`clock_timestamp()` }).where(and(eq(runs.status, "queued"), sql`exists (select 1 from ${messagingRunOrigins} inner join ${messagingInbound} on ${messagingInbound.id} = ${messagingRunOrigins.inboundId} and ${messagingInbound.userId} = ${input.userId} where ${messagingRunOrigins.userId} = ${input.userId} and ${messagingRunOrigins.threadId} = ${runs.threadId} and ${messagingRunOrigins.runId} = ${runs.id} and ${messagingInbound.routineIds} @> ${JSON.stringify([input.id])}::jsonb and ${messagingInbound.provider} = ${old.messageProvider})`));
    }
    return { schedule: row!, skipped, reason };
  });
}

/** Shared inbound runs outlive a routine; their source guard prevents a revoked queued execution. */
export async function deleteSchedule(db: Db, userId: string, id: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [schedule] = await tx.select().from(schedules).where(and(eq(schedules.userId, userId), eq(schedules.id, id))).for("update");
    if (!schedule) return false;
    await stageWakeup(tx, { ...schedule, enabled: false });
    const pending = await tx.select({ runId: scheduleFires.runId }).from(scheduleFires).where(and(eq(scheduleFires.userId, userId), eq(scheduleFires.scheduleId, id), eq(scheduleFires.status, "pending")));
    for (const fire of pending) {
      if (!fire.runId) continue;
      const [run] = await tx.select({ taskId: runs.taskId }).from(runs).where(and(eq(runs.threadId, schedule.threadId), eq(runs.id, fire.runId), eq(runs.status, "queued")));
      if (run?.taskId) await tx.delete(routineTasks).where(and(eq(routineTasks.id, run.taskId), eq(routineTasks.userId, userId), eq(routineTasks.scheduleId, id)));
    }
    // Its tasks stay as history of the thread's runs; they no longer name it.
    await tx.update(routineTasks).set({ scheduleId: null }).where(and(eq(routineTasks.userId, userId), eq(routineTasks.scheduleId, id)));
    await tx.delete(schedules).where(and(eq(schedules.userId, userId), eq(schedules.id, id)));
    return true;
  });
}

/** The worker enumerates owners, then scopes each schedule and fire query to that owner. */
/**
 * Test-only scope (RoutineScope): the users a worker in a test may touch, so it never runs another
 * test's routines in a shared database. Production passes none: every user.
 */
export type RoutineScope = readonly string[] | undefined;

export async function scheduleOwners(db: Db, scope?: RoutineScope): Promise<string[]> {
  return (await db.select({ id: users.id }).from(users).where(scope ? inArray(users.id, [...scope]) : undefined).orderBy(users.id)).map((row) => row.id);
}

/**
 * Fires the user's most overdue routine: its fire, task, queued run and job in one transaction,
 * the missed occurrences into a ledger, and the next wake-up. An occurrence closer to this fire than
 * `minIntervalMs` (a DST quirk, a floor raised since the routine was saved) is skipped as
 * too_frequent rather than run; a one-shot never is. Only an expression that cannot run disables it.
 */
export async function offerDueSchedule(db: Db, input: { userId: string; routineId?: string; scheduledFor?: Date; now?: Date; durable?: boolean; minIntervalMs: number; next(cron: string, timezone: string, after: Date, triggers: ScheduleRow["triggers"], anchor?: Date): Date | null }): Promise<{ scheduleId: string; invalid: boolean; tooFrequent: number } | undefined> {
  return db.transaction(async (tx) => {
    if (!await lockActorAccess(tx, input.userId)) return undefined;
    const clock = input.now ? sql`${input.now.toISOString()}::timestamptz` : sql`clock_timestamp()`;
    const [time] = await tx.execute<{ now: Date }>(sql`select ${clock} as now`);
    const now = new Date(time!.now);
    const [row] = await tx.select().from(schedules).where(and(eq(schedules.userId, input.userId), eq(schedules.enabled, true), input.routineId ? eq(schedules.id, input.routineId) : undefined, input.scheduledFor ? eq(schedules.nextRunAt, input.scheduledFor) : undefined, lte(schedules.nextRunAt, clock))).orderBy(schedules.nextRunAt, schedules.id).limit(1).for("update", input.routineId ? {} : { skipLocked: true });
    if (!row || !row.nextRunAt) return undefined;
    if (!await hasActiveBotAccess(tx, row)) {
      await pauseRoutines(tx, and(eq(schedules.userId, row.userId), eq(schedules.id, row.id))!, row.userId, "access_revoked", true);
      return undefined;
    }
    const firedAt = row.nextRunAt;
    const isOnce = (time: Date) => row.triggers?.some((trigger) => trigger.type === "once" && Date.parse(trigger.runAt) === time.getTime()) ?? false;
    let next: Date | null;
    let missed: Date | null;
    const tooSoon: Date[] = [];
    try {
      missed = input.next(row.cron, row.timezone, firedAt, row.triggers, firedAt);
      next = input.next(row.cron, row.timezone, new Date(Math.max(now.getTime(), firedAt.getTime())), row.triggers, firedAt);
      while (next && tooSoon.length < 100 && next.getTime() - firedAt.getTime() < input.minIntervalMs && !isOnce(next)) {
        tooSoon.push(next);
        next = input.next(row.cron, row.timezone, next, row.triggers, firedAt);
      }
    }
    catch {
      await tx.insert(scheduleFires).values({ scheduleId: row.id, userId: input.userId, scheduledFor: row.nextRunAt, runId: crypto.randomUUID(), status: "failed", reason: "invalid_schedule" }).onConflictDoNothing({ target: [scheduleFires.scheduleId, scheduleFires.scheduledFor] });
      await pauseRoutines(tx, and(eq(schedules.userId, row.userId), eq(schedules.id, row.id))!, row.userId, "invalid_schedule", true);
      return { scheduleId: row.id, invalid: true, tooFrequent: 0 };
    }
    const runId = crypto.randomUUID();
    const kind = isOnce(firedAt) ? "once" : "cron";
    if (tooSoon.length > 0) await tx.insert(scheduleFires).values(tooSoon.map((scheduledFor) => ({ scheduleId: row.id, userId: input.userId, scheduledFor, status: "skipped", reason: "too_frequent" }))).onConflictDoNothing({ target: [scheduleFires.scheduleId, scheduleFires.scheduledFor] });
    let fire: { id: string } | undefined;
    if (row.channelId) {
      // A group routine sends a request to its assigned member. The request records the
      // routine as the root so its tasks cannot manage the group.
      [fire] = await tx.insert(scheduleFires).values({ scheduleId: row.id, userId: input.userId, scheduledFor: firedAt, status: "started", kind })
        .onConflictDoNothing({ target: [scheduleFires.scheduleId, scheduleFires.scheduledFor] }).returning({ id: scheduleFires.id });
      if (fire) {
        const posted = await postRoutineRequest(tx, { userId: input.userId, channelId: row.channelId, routine: row, operationId: `routine:${row.id}:${fire.id}`, coalesce: kind === "cron" });
        if (posted !== "posted") await tx.update(scheduleFires).set({ status: "skipped", reason: posted }).where(and(eq(scheduleFires.userId, input.userId), eq(scheduleFires.id, fire.id)));
      }
    } else {
      // The thread lock serializes this check with lease acquisition. Keep accepted snapshots after edits.
      await lockThreadForWrite(tx, { userId: row.userId, threadId: row.threadId });
      const [waiting] = kind === "cron" ? await tx.select({ id: runs.id }).from(scheduleFires)
        .innerJoin(runs, and(eq(runs.id, scheduleFires.runId), eq(runs.threadId, row.threadId)))
        .innerJoin(routineTasks, and(eq(routineTasks.id, runs.taskId), eq(routineTasks.userId, row.userId), eq(routineTasks.scheduleId, row.id)))
        .where(and(eq(scheduleFires.userId, row.userId), eq(scheduleFires.scheduleId, row.id), eq(scheduleFires.kind, "cron"),
          eq(scheduleFires.status, "pending"), eq(runs.status, "queued"), eq(runs.leaseFence, 0), sql`${runs.stopRequestedAt} is null`,
          eq(routineTasks.prompt, row.prompt), sql`${routineTasks.modelId} is not distinct from ${row.modelId}`,
          sql`${routineTasks.thinkingLevel} is not distinct from ${row.thinkingLevel}`)).limit(1) : [];
      [fire] = await tx.insert(scheduleFires).values({ scheduleId: row.id, userId: input.userId, scheduledFor: firedAt,
        runId: waiting ? null : runId, status: waiting ? "skipped" : "pending", reason: waiting ? "coalesced" : null, kind }).onConflictDoNothing({ target: [scheduleFires.scheduleId, scheduleFires.scheduledFor] }).returning({ id: scheduleFires.id });
      if (fire && !waiting) {
        const [task] = await tx.insert(routineTasks).values({ userId: input.userId, scheduleId: row.id, botId: row.botId, threadId: row.threadId, prompt: row.prompt, modelId: row.modelId, thinkingLevel: row.thinkingLevel }).returning();
        await tx.insert(runs).values({ id: runId, threadId: row.threadId, taskId: task!.id, status: "queued", initiator: "routine" });
        // The fire names its run's thread once the run exists (schedule_fires_run_fk).
        await tx.update(scheduleFires).set({ runThreadId: row.threadId }).where(and(eq(scheduleFires.userId, input.userId), eq(scheduleFires.id, fire.id)));
        if (input.durable) await queueRoutineExecution(tx, { userId: input.userId, threadId: row.threadId, runId });
        else {
          await tx.insert(backgroundJobs).values({ userId: input.userId, threadId: row.threadId, runId });
          await publishThreadChanges(tx, [row.threadId]);
        }
      }
    }
    if (fire && missed && missed.getTime() <= now.getTime()) await tx.insert(scheduleCoalesces).values({ userId: input.userId, scheduleId: row.id, cursor: missed, until: now, cron: row.cron, timezone: row.timezone, triggers: row.triggers });
    await tx.update(schedules).set({ nextRunAt: next, updatedAt: clock, ...(next === null && !fire && !row.webhookEnabled && !row.githubEnabled && !row.messageProvider ? { enabled: false } : {}) }).where(and(eq(schedules.userId, input.userId), eq(schedules.id, row.id), eq(schedules.nextRunAt, row.nextRunAt)));
    await stageWakeup(tx, { ...row, nextRunAt: next });
    return { scheduleId: row.id, invalid: false, tooFrequent: tooSoon.length };
  });
}

/**
 * Run a routine once now, outside its schedule (rakazo routines.testRun): a manual fire, task, queued
 * run and job in one transaction, dispatched like any other fire (caps, busy thread, lease). The
 * routine's own next wake-up is untouched. A manual fire still waiting is returned instead of a
 * second one, so a double click starts one run. Manual runs also work while paused.
 */
export async function fireScheduleNow(db: Db, input: { userId: string; id: string }): Promise<{ runId: string; threadId: string } | { channelId: string } | "not_found"> {
  return db.transaction(async (tx) => {
    await tx.select({ id: users.id }).from(users).where(eq(users.id, input.userId)).for("no key update");
    const [row] = await tx.select().from(schedules).where(and(eq(schedules.userId, input.userId), eq(schedules.id, input.id))).for("update");
    if (!row || !await lockActorAccess(tx, input.userId) || !await hasActiveBotAccess(tx, row)) return "not_found";
    if (row.channelId) {
      // Run now of a group routine posts its request at once; the reply comes in the group.
      const [fire] = await tx.insert(scheduleFires).values({ scheduleId: row.id, userId: input.userId, scheduledFor: sql`clock_timestamp()`, status: "started", kind: "manual" }).returning({ id: scheduleFires.id });
      const posted = await postRoutineRequest(tx, { userId: input.userId, channelId: row.channelId, routine: row, operationId: `routine:${row.id}:${fire!.id}`, coalesce: false });
      if (posted !== "posted") return "not_found";
      return { channelId: row.channelId };
    }
    const [target] = await tx.select({ id: threads.id }).from(threads).where(and(eq(threads.userId, input.userId), eq(threads.id, row.threadId), eq(threads.botId, row.botId), isNull(threads.archivedAt))).for("share");
    if (!target) return "not_found";
    const [waiting] = await tx.select({ runId: scheduleFires.runId }).from(scheduleFires).where(and(eq(scheduleFires.userId, input.userId), eq(scheduleFires.scheduleId, row.id), eq(scheduleFires.kind, "manual"), eq(scheduleFires.status, "pending"))).limit(1);
    if (waiting?.runId) return { runId: waiting.runId, threadId: row.threadId };
    const runId = crypto.randomUUID();
    const [task] = await tx.insert(routineTasks).values({ userId: input.userId, scheduleId: row.id, botId: row.botId, threadId: row.threadId, prompt: row.prompt, modelId: row.modelId, thinkingLevel: row.thinkingLevel }).returning();
    await tx.insert(runs).values({ id: runId, threadId: row.threadId, taskId: task!.id, status: "queued", initiator: "routine" });
    await tx.insert(scheduleFires).values({ scheduleId: row.id, userId: input.userId, scheduledFor: sql`clock_timestamp()`, runId, runThreadId: row.threadId, status: "pending", kind: "manual" });
    await queueRoutineExecution(tx, { userId: input.userId, threadId: row.threadId, runId });
    return { runId, threadId: row.threadId };
  });
}

/** Handle each terminal outcome once, with the same routine/thread lock order as wakeups. */
export async function recoverRoutine(db: Db, scope: Extract<BackgroundJob, { name: "routine.recover" }>["payload"],
  receipt: JobReceipt, next: (cron: string, zone: string, after: Date, triggers: ScheduleRow["triggers"], anchor?: Date) => Date | null) {
  await db.transaction(async (tx) => {
    if (!await lockCurrentBackgroundJob(tx, receipt)) return;
    if (!await lockActorAccess(tx, scope.userId)) { await retireBackgroundJob(tx, receipt); return; }
    const now = await databaseNow(tx);
    const [source] = await tx.select({ task: routineTasks, run: runs }).from(runs).innerJoin(routineTasks,
      and(eq(routineTasks.id, runs.taskId), eq(routineTasks.threadId, runs.threadId), eq(routineTasks.userId, scope.userId)))
      .where(and(eq(runs.threadId, scope.threadId), eq(runs.id, scope.runId)));
    if (scope.action === "retry" && source?.run.finishedAt && now.getTime() < source.run.finishedAt.getTime() + 720_000) return;
    await retireBackgroundJob(tx, receipt);
    if (!source?.task.scheduleId) return;
    const [routine] = await tx.select().from(schedules).where(and(eq(schedules.id, source.task.scheduleId), eq(schedules.userId, scope.userId))).for("update");
    if (!routine) return;
    if (scope.action !== "retry") {
      const failures = scope.action === "clear" ? 0 : Math.min(10, routine.accountFailures + 1);
      let nextRunAt = routine.nextRunAt;
      if (routine.enabled && nextRunAt) {
        const boundary = new Date(now.getTime() + (failures ? Math.min(86_400_000, 300_000 * 2 ** (failures - 1)) : 0));
        if (!failures || nextRunAt < boundary) nextRunAt = next(routine.cron, routine.timezone, boundary, routine.triggers, failures ? nextRunAt : undefined) ?? nextRunAt;
      }
      await tx.update(schedules).set({ accountFailures: failures, nextRunAt }).where(and(eq(schedules.id, routine.id), eq(schedules.userId, scope.userId)));
      if (nextRunAt?.getTime() !== routine.nextRunAt?.getTime()) await stageWakeup(tx, { ...routine, nextRunAt });
      return;
    }
    if (source.run.status !== "failed" || source.run.retryOfRunId || routine.threadId !== scope.threadId || routine.pauseReason || !await hasActiveBotAccess(tx, routine) ||
      (!routine.enabled && !routine.triggers?.some((trigger) => trigger.type === "once")) ||
      (routine.nextRunAt && routine.nextRunAt.getTime() <= now.getTime() + 30 * 60_000)) return;
    await lockThreadForWrite(tx, scope);
    const [safe] = await tx.execute(sql`select 1 from threads t
      where t.id = ${scope.threadId} and t.user_id = ${scope.userId} and t.bot_id = ${routine.botId} and t.archived_at is null
      and not exists (select 1 from messages where thread_id = t.id and run_id = ${scope.runId} and role in ('assistant','tool'))
      and not exists (select 1 from events where thread_id = t.id and run_id = ${scope.runId} and type = 'TOOL_CALL_START')
      and not exists (select 1 from audit_events where user_id = t.user_id and thread_id = t.id and run_id = ${scope.runId} and tool_call_id is not null)
      and not exists (select 1 from external_effects where user_id = t.user_id and thread_id = t.id and (run_id = ${scope.runId} or executed_run_id = ${scope.runId}))
      and not exists (select 1 from runs r join routine_tasks rt on rt.id = r.task_id and rt.thread_id = r.thread_id
        where rt.user_id = t.user_id and rt.schedule_id = ${routine.id} and (r.retry_of_run_id = ${scope.runId} or r.created_at >
          (select created_at from runs where thread_id = t.id and id = ${scope.runId})))`);
    if (!safe) return;
    const runId = crypto.randomUUID();
    await tx.insert(runs).values({ id: runId, threadId: scope.threadId, taskId: source.task.id, initiator: "routine", status: "queued", retryOfRunId: scope.runId });
    await queueRoutineExecution(tx, { userId: scope.userId, threadId: scope.threadId, runId });
  });
}

/**
 * Drain a bounded part of a missed-fire ledger while leaving new due work runnable. A ledger whose
 * occurrences cannot be enumerated is dropped (failed): it only records skips, and must not hold
 * up the user's other work on every sweep.
 */
export async function recordCoalescedBatch(db: Db, input: { userId: string; next(cron: string, timezone: string, after: Date, triggers: ScheduleRow["triggers"], anchor?: Date): Date | null }): Promise<{ scheduleId: string; count: number; failed: boolean } | undefined> {
  return db.transaction(async (tx) => {
    const [batch] = await tx.select().from(scheduleCoalesces).where(eq(scheduleCoalesces.userId, input.userId)).orderBy(scheduleCoalesces.createdAt, scheduleCoalesces.id).limit(1).for("update", { skipLocked: true });
    if (!batch) return undefined;
    const scope = and(eq(scheduleCoalesces.id, batch.id), eq(scheduleCoalesces.userId, input.userId));
    try {
      // A savepoint: a failure undoes this batch's rows and leaves the transaction usable.
      return await tx.transaction(async (step) => {
        let cursor: Date | null = batch.cursor;
        let count = 0;
        for (let i = 0; i < 100 && cursor && cursor.getTime() <= batch.until.getTime(); i++) {
          const inserted = await step.insert(scheduleFires).values({ userId: input.userId, scheduleId: batch.scheduleId, scheduledFor: cursor, status: "skipped", reason: "coalesced" }).onConflictDoNothing({ target: [scheduleFires.scheduleId, scheduleFires.scheduledFor] }).returning({ id: scheduleFires.id });
          count += inserted.length;
          const following: Date | null = input.next(batch.cron, batch.timezone, cursor, batch.triggers, cursor);
          if (following && following.getTime() <= cursor.getTime()) throw new Error("Routine occurrence did not advance");
          cursor = following;
        }
        if (!cursor || cursor.getTime() > batch.until.getTime()) await step.delete(scheduleCoalesces).where(scope);
        else await step.update(scheduleCoalesces).set({ cursor }).where(scope);
        return { scheduleId: batch.scheduleId, count, failed: false };
      });
    } catch {
      await tx.delete(scheduleCoalesces).where(scope);
      return { scheduleId: batch.scheduleId, count: 0, failed: true };
    }
  });
}

export type ClaimedScheduleFire = { fireId: string; schedule: ScheduleRow; runId: string; scheduledFor: Date; leaseToken: string };
/**
 * Leases the pending fire of `runId`. undefined: it is leased or being dispatched (try again later).
 * settled: the run has no pending fire any more (it was dispatched, skipped or failed), so its job
 * has nothing left to do.
 */
export async function claimScheduleFire(db: Db, input: { userId: string; now?: Date; runId: string }): Promise<ClaimedScheduleFire | "settled" | undefined> {
  return db.transaction(async (tx) => {
    const clock = input.now ? sql`${input.now.toISOString()}::timestamptz` : sql`clock_timestamp()`;
    const [fire] = await tx.select().from(scheduleFires).where(and(eq(scheduleFires.userId, input.userId), eq(scheduleFires.status, "pending"), eq(scheduleFires.runId, input.runId), or(sql`${scheduleFires.leaseUntil} is null`, lte(scheduleFires.leaseUntil, clock)))).orderBy(scheduleFires.scheduledFor).limit(1).for("update", { skipLocked: true });
    if (!fire) {
      // A plain read sees a pending fire another transaction holds locked.
      const [pending] = await tx.select({ id: scheduleFires.id }).from(scheduleFires).where(and(eq(scheduleFires.userId, input.userId), eq(scheduleFires.runId, input.runId), eq(scheduleFires.status, "pending"))).limit(1);
      return pending ? undefined : "settled";
    }
    const [schedule] = await tx.select().from(schedules).where(and(eq(schedules.userId, input.userId), eq(schedules.id, fire.scheduleId)));
    if (!schedule || !fire.runId) return undefined;
    const leaseToken = crypto.randomUUID();
    await tx.update(scheduleFires).set({ leaseToken, leaseUntil: sql`${clock} + interval '1 minute'` }).where(and(eq(scheduleFires.id, fire.id), eq(scheduleFires.userId, input.userId)));
    return { fireId: fire.id, schedule, runId: fire.runId, scheduledFor: fire.scheduledFor, leaseToken };
  });
}

export type FireResult = "fired" | "busy" | "interrupt_pending" | "disabled" | "failed" | "lost";
/**
 * deferred: a one-shot or webhook wake-up that waits for a busy thread (its run stays queued).
 * contended: another dispatch held the lock; the job is requeued without using up an attempt.
 */
export type DispatchResult = { outcome: FireResult } | { outcome: "deferred"; reason: "busy" | "interrupt_pending" } | { outcome: "contended" };
export async function dispatchScheduleFire(db: Db, input: { claim: ClaimedScheduleFire; now?: Date; maxConcurrent: number; scope?: RoutineScope; start(schedule: ScheduleRow): Promise<"started" | "busy" | "interrupt_pending" | "failed"> }): Promise<DispatchResult> {
  const { claim } = input;
  return db.transaction(async (tx) => {
    const clock = input.now ? sql`${input.now.toISOString()}::timestamptz` : sql`clock_timestamp()`;
    // A blocked advisory lock must not exhaust the pool while the winner opens its run.
    // A scoped (test) dispatch counts and locks only its own users.
    const lockKey = input.scope ? sql`hashtextextended(${`routine_dispatch:${[...input.scope].sort().join(",")}`}, 0)` : sql`14598107`;
    const [lock] = await tx.execute<{ acquired: boolean }>(sql`select pg_try_advisory_xact_lock(${lockKey}) as acquired`);
    if (!lock?.acquired) {
      // Another dispatch holds the lock: not this fire's fault. Its claim is released for the requeued job.
      await tx.update(scheduleFires).set({ leaseUntil: null, leaseToken: null }).where(and(eq(scheduleFires.userId, claim.schedule.userId), eq(scheduleFires.id, claim.fireId), eq(scheduleFires.leaseToken, claim.leaseToken)));
      return { outcome: "contended" };
    }
    const [current] = await tx.select().from(schedules).where(and(eq(schedules.userId, claim.schedule.userId), eq(schedules.id, claim.schedule.id))).for("update");
    if (!current) return { outcome: "lost" };
    const [fire] = await tx.select().from(scheduleFires).where(and(eq(scheduleFires.userId, claim.schedule.userId), eq(scheduleFires.id, claim.fireId), eq(scheduleFires.status, "pending"), eq(scheduleFires.leaseToken, claim.leaseToken), sql`${scheduleFires.leaseUntil} > ${clock}`)).for("update");
    if (!fire) return { outcome: "lost" };
    const [existing] = await tx.select({ id: runs.id, status: runs.status, taskId: runs.taskId }).from(runs).innerJoin(threads, eq(threads.id, runs.threadId)).where(and(eq(threads.userId, claim.schedule.userId), eq(threads.id, claim.schedule.threadId), eq(runs.id, claim.runId)));
    let outcome: FireResult;
    if (existing && existing.status !== "queued") outcome = "fired";
    else {
      if (!current.enabled && fire.kind !== "manual") outcome = "disabled";
      else {
        const access = await hasActiveBotAccess(tx, current);
        const [thread] = await tx.select().from(threads).where(and(eq(threads.userId, current.userId), eq(threads.id, current.threadId)));
        const [pending] = await tx.select({ id: runInterrupts.id }).from(runInterrupts).where(and(eq(runInterrupts.userId, current.userId), eq(runInterrupts.threadId, current.threadId), eq(runInterrupts.status, "pending"), sql`${runInterrupts.expiresAt} > ${clock}`)).limit(1);
        let active = 0;
        let userActive = 0;
        const owners = await tx.select({ id: users.id }).from(users).where(input.scope ? inArray(users.id, [...input.scope]) : undefined);
        for (const owner of owners) {
          const [count] = await tx.select({ n: sql<number>`count(*)::int` }).from(runs).innerJoin(threads, eq(threads.id, runs.threadId)).where(and(eq(threads.userId, owner.id), eq(runs.initiator, "routine"), eq(runs.status, "running")));
          active += count!.n;
          if (owner.id === current.userId) userActive = count!.n;
        }
        const gone = !access || !thread || thread.archivedAt;
        // A routine whose bot or thread is archived (or no longer local) is paused, not skipped forever.
        if (gone) {
          const reason = !access ? "access_revoked" : "thread_archived";
          const [paused] = await tx.update(schedules).set({ enabled: false, pauseReason: reason, updatedAt: clock })
            .where(and(eq(schedules.userId, current.userId), eq(schedules.id, current.id))).returning();
          await stageWakeup(tx, paused!);
          await recordRoutineChange(tx, paused!, current.userId, "routine.paused", reason, true);
        }
        outcome = gone ? "disabled" : pending ? "interrupt_pending" : userActive >= 4 || active >= input.maxConcurrent ? "busy" : await input.start(current).then((value) => value === "started" ? "fired" : value);
      }
    }
    // A single wake-up (one-shot, webhook) waits for the thread instead of being dropped: its run
    // stays queued and its job is retried (rakazo continueRun leases a queued run once it can).
    if ((outcome === "busy" || outcome === "interrupt_pending") && fire.kind !== "cron") {
      await tx.update(scheduleFires).set({ leaseUntil: null, leaseToken: null }).where(and(eq(scheduleFires.userId, claim.schedule.userId), eq(scheduleFires.id, fire.id), eq(scheduleFires.leaseToken, claim.leaseToken)));
      return { outcome: "deferred", reason: outcome };
    }
    if (outcome !== "fired" && existing?.status === "queued" && existing.taskId) {
      const [currentRun] = await tx.select({ status: runs.status }).from(runs).innerJoin(threads, eq(threads.id, runs.threadId)).where(and(eq(threads.userId, claim.schedule.userId), eq(runs.threadId, claim.schedule.threadId), eq(runs.id, claim.runId))).for("update");
      if (currentRun && currentRun.status !== "queued") outcome = "fired";
      else if (currentRun) await tx.delete(routineTasks).where(and(eq(routineTasks.id, existing.taskId), eq(routineTasks.userId, claim.schedule.userId)));
    }
    await tx.update(scheduleFires).set({ status: outcome === "fired" ? "started" : outcome === "failed" ? "failed" : "skipped", reason: outcome === "fired" ? null : outcome, leaseUntil: null, leaseToken: null }).where(and(eq(scheduleFires.userId, claim.schedule.userId), eq(scheduleFires.id, fire.id), eq(scheduleFires.leaseToken, claim.leaseToken)));
    if (current.nextRunAt === null && !current.webhookEnabled && !current.githubEnabled && !current.messageProvider) {
      // A routine with nothing left to wake it ends once no wake-up of it still waits.
      const [waiting] = await tx.select({ id: scheduleFires.id }).from(scheduleFires).where(and(eq(scheduleFires.userId, current.userId), eq(scheduleFires.scheduleId, current.id), eq(scheduleFires.status, "pending"), ne(scheduleFires.id, fire.id))).limit(1);
      if (!waiting) await tx.update(schedules).set({ enabled: false, updatedAt: clock }).where(and(eq(schedules.userId, current.userId), eq(schedules.id, current.id), sql`${schedules.nextRunAt} is null`));
    }
    return { outcome };
  });
}

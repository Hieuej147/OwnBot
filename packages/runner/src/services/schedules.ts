import type { BotWait, CreateScheduleBody, RoutineRunNowResponse, Schedule, UpdateScheduleBody } from "@ownbot/contracts";
import { type Db, type ScheduleRow, listRoutineRuns, accountTimezone, closeBotWait, listBotWaits, changeSchedule, createSchedule, databaseNow, deleteSchedule, fireScheduleNow, getAccessibleBot, getOwnedSchedule, hasActiveBotAccess, listSchedules, listScheduleFires, pauseOwnedSchedule } from "@ownbot/db";
import { InvalidScheduleError, firstScheduleBoundary, nextRoutineRun, resolveScheduleTriggers } from "./schedule-timing.ts";
import { hasOwnerModelLock } from "../executor/provider-access.ts";
import { toWireEvent } from "../agui/event-log.ts";
import { logEvent } from "../logging/logger.ts";

export class ScheduleError extends Error {
  constructor(readonly code: "not_found" | "forbidden" | "invalid_schedule" | "schedule_limit" | "duplicate_name" | "schedule_pending", readonly reason?: "too_frequent") { super(code); this.name = "ScheduleError"; }
}

/**
 * A routine as the API shows it. cron and timezone are its first recurring trigger's (the stored
 * columns of a routine saved with only one-shots or a webhook hold a placeholder): null when it has none.
 */
const response = (row: ScheduleRow): Schedule => {
  const recurring = row.triggers ? row.triggers.find((trigger) => trigger.type === "cron") ?? null : { cron: row.cron, timezone: row.timezone };
  return {
    id: row.id, botId: row.botId, threadId: row.threadId, channelId: row.channelId, name: row.name, cron: recurring?.cron ?? null, timezone: recurring?.timezone ?? null,
    prompt: row.prompt, enabled: row.enabled, nextRunAt: row.nextRunAt?.toISOString() ?? null,
    ...(row.pauseReason ? { pauseReason: row.pauseReason } : {}),
    triggers: row.triggers ?? [{ type: "cron", cron: row.cron, timezone: row.timezone }], modelId: row.modelId, thinkingLevel: row.thinkingLevel,
    notify: row.notify, notificationBindingIds: row.notificationBindingIds, webhookEnabled: row.webhookEnabled, githubEnabled: row.githubEnabled, messageProvider: row.messageProvider,
    createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(),
  };
};

function timing<T>(fn: () => T): T {
  try { return fn(); }
  catch (error) { if (error instanceof InvalidScheduleError) throw new ScheduleError("invalid_schedule", error.reason === "too_frequent" ? "too_frequent" : undefined); throw error; }
}

export function createScheduleService(db: Db, options: { now?: () => Date } = {}) {
  /** The database's clock (a test's clock when given): due times, delays and "in the past" agree with the worker's. */
  const clock = async (): Promise<Date> => options.now?.() ?? databaseNow(db);
  async function lockedModel(userId: string, botId: string) {
    const bot = await getAccessibleBot(db, { userId, botId });
    if (bot?.runtimeKind !== "cli" || !bot.provider) return false;
    return hasOwnerModelLock(db, userId, bot.provider, bot.memberPrivate);
  }
  const update = async (userId: string, id: string, fields: UpdateScheduleBody & { enabled?: boolean }): Promise<Schedule> => {
    if (typeof fields.threadId === "string") {
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(fields.threadId)) throw new ScheduleError("not_found");
      fields = { ...fields, threadId: fields.threadId.toLowerCase() };
    }
    if (fields.modelId !== undefined) {
      const routine = await getOwnedSchedule(db, userId, id);
      if (!routine) throw new ScheduleError("not_found");
      if (await lockedModel(userId, routine.botId)) {
        const { modelId: _modelId, ...rest } = fields;
        fields = rest;
      }
    }
    const now = await clock();
    const result = await changeSchedule(db, { userId, id, fields: (old) => {
      const cron = fields.cron ?? old.cron;
      const timezone = fields.timezone ?? old.timezone;
      const changed = fields.startAt !== undefined || fields.crons !== undefined || fields.triggers !== undefined || fields.cron !== undefined || fields.timezone !== undefined;
      if (fields.startAt && !fields.cron && !fields.crons && !fields.triggers && old.triggers?.some((trigger) => trigger.type !== "cron")) throw new ScheduleError("invalid_schedule");
      const entries = fields.crons ? fields.crons.map((cron) => ({ type: "cron" as const, cron, timezone })) : fields.triggers ?? (fields.cron === undefined && old.triggers?.every((trigger) => trigger.type === "cron") ? old.triggers.map((trigger) => ({ ...trigger, timezone })) : [{ type: "cron" as const, cron, timezone }]);
      const triggers = changed ? timing(() => resolveScheduleTriggers(entries, now)) : old.triggers;
      const nextRunAt = changed || (fields.enabled === true && !old.enabled) ? timing(() => nextRoutineRun(cron, timezone, firstScheduleBoundary(now, fields.startAt, triggers), triggers)) : old.nextRunAt;
      const messageProvider = fields.messageProvider === undefined ? old.messageProvider : fields.messageProvider;
      if ((changed || fields.enabled === true) && !nextRunAt && !(fields.webhookEnabled ?? old.webhookEnabled) && !(fields.githubEnabled ?? old.githubEnabled) && !messageProvider) throw new ScheduleError("invalid_schedule");
      const { startAt: _startAt, triggers: _inputTriggers, crons: _crons, ...other } = fields;
      return { ...other, ...(changed ? { triggers, cron: triggers?.find((entry) => entry.type === "cron")?.cron ?? cron, timezone: triggers?.find((entry) => entry.type === "cron")?.timezone ?? timezone } : {}), ...(changed || (fields.enabled === true && !old.enabled) ? { nextRunAt } : {}), ...((fields.webhookEnabled === false || fields.githubEnabled === false || fields.messageProvider === null) && nextRunAt === null && !(fields.webhookEnabled ?? old.webhookEnabled) && !(fields.githubEnabled ?? old.githubEnabled) && !messageProvider ? { enabled: false } : {}) };
    } });
    if (!result) throw new ScheduleError("not_found");
    if (result === "limit") throw new ScheduleError("schedule_limit");
    if (result === "duplicate_name") throw new ScheduleError("duplicate_name");
    if (result === "pending") throw new ScheduleError("schedule_pending");
    if (result === "forbidden") throw new ScheduleError("forbidden");
    if (result.skipped > 0) logEvent({ event: "schedule.skipped", scheduleId: result.schedule.id, reason: result.reason!, count: result.skipped });
    return response(result.schedule);
  };
  return {
    async requireOwned(userId: string, id: string) {
      if (!await getOwnedSchedule(db, userId, id)) throw new ScheduleError("not_found");
    },
    async runs(userId: string, id: string, query: { limit: number; cursor?: string }) {
      const rows = await listRoutineRuns(db, userId, id, query.limit + 1, query.cursor);
      if (!rows) throw new ScheduleError("not_found");
      const page = rows.slice(0, query.limit).map((row) => {
        const scheduled = new Date(row.scheduled_for);
        const started = row.started_at ? new Date(row.started_at) : null;
        const frame = row.error_frame ? toWireEvent({ type: "RUN_ERROR", payload: row.error_frame }) : null;
        return { runId: row.run_id, threadId: row.thread_id, fireId: row.fire_id, status: row.status,
          scheduledFor: scheduled.toISOString(), startedAt: started?.toISOString() ?? null,
          finishedAt: row.finished_at ? new Date(row.finished_at).toISOString() : null,
          delayMs: started ? Math.max(0, started.getTime() - scheduled.getTime()) : null, messageId: row.message_id,
          error: frame && "message" in frame && typeof frame.message === "string" ? frame.message : null,
          reply: row.message_id ? "Replied" : row.status === "completed" ? "No reply" : null };
      });
      const last = page.at(-1);
      return { runs: page, nextCursor: last && rows.length > query.limit ? `${last.threadId}/${last.runId}` : null };
    },
    async fires(userId: string, id: string, query: { offset: number; limit: number; cursor?: string }) {
      const rows = await listScheduleFires(db, userId, id, query.offset, query.limit + 1, query.cursor);
      if (!rows) throw new ScheduleError("not_found");
      return { fires: rows.slice(0, query.limit).map((row) => ({ ...row, scheduledFor: row.scheduledFor.toISOString(), finishedAt: row.finishedAt?.toISOString() ?? null, status: row.status === "started" ? "fired" as const : row.status })), nextOffset: rows.length > query.limit ? query.offset + query.limit : null, nextCursor: rows.length > query.limit ? rows[query.limit - 1]!.id : null };
    },
    async list(userId: string): Promise<Schedule[]> { return (await listSchedules(db, userId)).map((row) => response(row)); },
    async create(userId: string, body: CreateScheduleBody): Promise<Schedule> {
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(body.botId)) throw new ScheduleError("not_found");
      if (!await hasActiveBotAccess(db, { userId, botId: body.botId })) throw new ScheduleError("not_found");
      if (body.threadId !== undefined && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(body.threadId)) throw new ScheduleError("not_found");
      const now = await clock();
      const defaultZone = body.timezone ?? await accountTimezone(db, userId);
      const triggers = timing(() => resolveScheduleTriggers(body.crons ? body.crons.map((cron) => ({ type: "cron" as const, cron, timezone: defaultZone })) : body.triggers ?? [{ type: "cron", cron: body.cron!, timezone: defaultZone }], now));
      const firstCron = triggers.find((trigger) => trigger.type === "cron");
      const cron = firstCron?.cron ?? "0 0 * * *";
      const timezone = firstCron?.timezone ?? "UTC";
      const nextRunAt = timing(() => nextRoutineRun(cron, timezone, firstScheduleBoundary(now, body.startAt, triggers), triggers));
      if (!nextRunAt && !body.webhookEnabled && !body.githubEnabled && !body.messageProvider) throw new ScheduleError("invalid_schedule");
      if (body.channelId !== undefined && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(body.channelId)) throw new ScheduleError("not_found");
      const modelId = body.modelId != null && !await lockedModel(userId, body.botId) ? body.modelId : null;
      const result = await createSchedule(db, { userId, botId: body.botId, ...(body.channelId ? { channelId: body.channelId.toLowerCase() } : body.threadId ? { threadId: body.threadId } : {}), ...(body.name ? { name: body.name } : {}), prompt: body.prompt, modelId, thinkingLevel: body.thinkingLevel ?? null, notify: body.notify ?? true, notificationBindingIds: body.notificationBindingIds ?? [], webhookEnabled: body.webhookEnabled ?? false, githubEnabled: body.githubEnabled ?? false, messageProvider: body.messageProvider ?? null, cron, timezone, triggers, nextRunAt });
      if (result === "not_found") throw new ScheduleError("not_found");
      if (result === "forbidden") throw new ScheduleError("forbidden");
      if (result === "duplicate_name") throw new ScheduleError("duplicate_name");
      if (result === "limit") throw new ScheduleError("schedule_limit");
      return response(result);
    },
    update,
    enable: (userId: string, id: string) => update(userId, id, { enabled: true }),
    disable: (userId: string, id: string) => update(userId, id, { enabled: false }),
    async pause(userId: string, id: string) {
      const row = await pauseOwnedSchedule(db, userId, id);
      if (!row) throw new ScheduleError("not_found");
      return response(row);
    },
    /** Runs the routine once now; its schedule is unchanged. */
    async runNow(userId: string, id: string): Promise<RoutineRunNowResponse> {
      const result = await fireScheduleNow(db, { userId, id });
      if (result === "not_found") throw new ScheduleError("not_found");
      logEvent({ event: "schedule.run_now", scheduleId: id, ...result });
      return result;
    },
    async remove(userId: string, id: string): Promise<void> {
      if (!(await deleteSchedule(db, userId, id))) throw new ScheduleError("not_found");
    },
    /** Every open wait of the user's bots, oldest first. */
    async waits(userId: string): Promise<BotWait[]> {
      return (await listBotWaits(db, { userId })).map((wait) => ({
        id: wait.id, botId: wait.botId, routineId: wait.scheduleId, note: wait.note, request: wait.requestText,
        createdAt: wait.createdAt.toISOString(), wokenAt: wait.wokenAt?.toISOString() ?? null,
      }));
    },
    /** The person cancels a wait. */
    async cancelWait(userId: string, id: string): Promise<void> {
      if (!(await closeBotWait(db, { userId, id }))) throw new ScheduleError("not_found");
    },
  };
}
export type ScheduleService = ReturnType<typeof createScheduleService>;

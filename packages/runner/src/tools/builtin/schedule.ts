import { z } from "zod";
import type { Schedule, UpdateScheduleBody } from "@ownbot/contracts";
import { getThreadForUser } from "@ownbot/db";
import { ScheduleError, type ScheduleService } from "../../services/schedules.ts";
import { defineTool } from "../define-tool.ts";
import type { RegisteredTool, ToolContext } from "../types.ts";
import { isTimeZone } from "./time.ts";

/** The schedule tools' names (rakazo schedule-tools.ts SCHEDULE_TOOL_NAMES). */
export const SCHEDULE_UPDATE_TOOL = "schedule_update";

export const timingFields = {
cron: z.string().trim().min(1).max(100).optional().describe("Five-field cron expression for a repeating routine."),
timezone: z.string().max(64).refine(isTimeZone, "not an IANA time zone").optional().describe("IANA time zone for the repeating schedule, such as Asia/Ho_Chi_Minh."),
every: z.number().int().positive().max(60).optional().describe("Repeat interval. Set unit as well."),
unit: z.enum(["minutes", "hours", "days"]).optional().describe("Unit for every."),
startAt: z.string().datetime({ offset: true }).optional().describe("Earliest start for a repeating schedule, as an ISO timestamp with a UTC offset."),
runAt: z.string().datetime({ offset: true }).optional().describe("When to run once, as an ISO timestamp with a UTC offset."),
delayMinutes: z.number().int().positive().max(525_600).optional().describe("Minutes from now for a single run."),
delaySeconds: z.number().int().positive().max(31_536_000).optional().describe("Seconds from now for a single run."),
};
const timingSchema = z.object(timingFields);
export type Timing = z.infer<typeof timingSchema>;
export function timingModes(args: Timing) {
  return [args.cron, args.every ?? args.unit, args.runAt, args.delayMinutes, args.delaySeconds].filter((value) => value !== undefined).length;
}
export function validTiming(args: Timing) {
  return (args.every === undefined) === (args.unit === undefined)
    && !(args.startAt && (args.runAt || args.delayMinutes || args.delaySeconds))
    && !(args.unit === "days" && args.every! > 31) && !(args.unit === "hours" && args.every! > 24);
}
const ScheduleCreateArgsSchema = z.object({
name: z.string().trim().min(1).max(200).describe("Label shown in Routines."),
  prompt: z.string().trim().min(1).max(16_384).describe("Instructions the bot should follow each time this routine runs."),
  ...timingFields,
}).strict().refine((args) => timingModes(args) === 1 && validTiming(args), "Give exactly one valid schedule");

export function scheduleTiming(args: Timing): Pick<UpdateScheduleBody, "cron" | "timezone" | "startAt" | "triggers"> {
  let cron = args.cron;
  if (args.every && args.unit) {
    if (args.unit === "minutes") cron = args.every === 60 ? "0 * * * *" : `*/${args.every} * * * *`;
    if (args.unit === "hours") cron = args.every === 24 ? "0 0 * * *" : `0 */${args.every} * * *`;
    if (args.unit === "days") cron = `0 0 */${args.every} * *`;
  }
  if (cron) return { cron, timezone: args.timezone, startAt: args.startAt };
  if (args.runAt) return { triggers: [{ type: "once", runAt: args.runAt }] };
  if (args.delaySeconds || args.delayMinutes) return { triggers: [{ type: "delay", delaySeconds: args.delaySeconds ?? args.delayMinutes! * 60 }] };
  return { timezone: args.timezone, startAt: args.startAt };
}

/** What the model may know of a routine; never its webhook secret. */
export const scheduleSummary = (schedule: Schedule) => ({
  routineId: schedule.id, name: schedule.name, prompt: schedule.prompt, triggers: schedule.triggers,
  enabled: schedule.enabled, nextRunAt: schedule.nextRunAt, threadId: schedule.threadId,
  ...(schedule.pauseReason ? { pauseReason: schedule.pauseReason } : {}),
});

/** A refusal the model can act on, as the routes' codes; anything else fails the call. */
export async function scheduleOutcome<T>(run: () => Promise<T>): Promise<T | { error: string }> {
  try { return await run(); }
  catch (error) {
    if (!(error instanceof ScheduleError)) throw error;
    return { error: error.code === "schedule_limit" ? "schedule_limit: too many enabled schedules" : error.code === "invalid_schedule" ? "invalid_schedule: the timing is invalid, in the past, or more frequent than allowed" : error.code };
  }
}

/** The bot of the run's own thread: schedules are the bot's, in the user's scope. */
async function threadBot(context: ToolContext): Promise<string> {
  const thread = await getThreadForUser(context.db, { userId: context.userId, threadId: context.threadId });
  if (!thread || thread.archivedAt) throw new Error("the thread is gone or archived");
  return thread.botId;
}

/**
 * schedule_create, schedule_list and schedule_cancel (rakazo schedule-tools.ts) on the routes' own
 * service, so the limits, validation and user scoping are the same. A schedule wakes in the run's
 * own thread; the model never names a thread, bot or user. Routine runs are not offered
 * schedule_update (runTools).
 */
/** Selects the routines managed from the bot's private chat. */
const ownRoutines = (rows: Schedule[], botId: string) => rows.filter((row) => row.botId === botId && !row.channelId);

export function createScheduleTools(schedules: ScheduleService): RegisteredTool[] {
  return [
    defineTool({
      surfaces: ["chat", "routine", "group"],
      area: "schedules",
      name: "schedule_create",
      description:
        'Create a reminder or recurring job for this bot in this conversation. Use for "remind me in 10 minutes" or "every morning send a summary". Repeats: cron (5 fields, optional IANA timezone) or every + unit. One-shot: runAt (ISO datetime with offset), delayMinutes or delaySeconds. prompt is what the bot is asked when it runs.',
      inputSchema: ScheduleCreateArgsSchema,
      exposure: "deferred",
      guidance: ["Schedules belong to the current bot. Use schedule_list to inspect existing schedules before changing them; use the returned routineId when names are ambiguous. Routine runs cannot update schedules."],
      intent: "write",
      describe: (_args, context) => ({ threadId: context.threadId }),
      async execute(args, permit, context) {
        const botId = await threadBot(context);
        context.redeem(permit);
        return scheduleOutcome(async () => scheduleSummary(await schedules.create(context.userId, { botId, threadId: context.threadId, name: args.name, prompt: args.prompt, ...scheduleTiming(args) })));
      },
    }),
    defineTool({
      surfaces: ["chat", "routine", "group"],
      area: "schedules",
      name: SCHEDULE_UPDATE_TOOL,
      description: "Update a routine belonging to this bot. Use schedule_list to get its routineId.",
      inputSchema: z.object({
routineId: z.string().uuid().describe("Routine ID returned by schedule_list."),
        name: z.string().trim().min(1).max(200).optional().describe("New label for the routine."),
prompt: z.string().trim().min(1).max(16384).optional().describe("Replacement instructions for future runs."),
        active: z.boolean().optional().describe("Use true to enable the routine or false to pause it."),
notify: z.boolean().optional().describe("Whether routine runs should send notifications."), ...timingFields,
      }).strict().refine((args) => Object.keys(args).length > 1 && timingModes(args) <= 1 && validTiming(args), "Give a valid change"),
      exposure: "deferred",
      intent: "write",
      describe: (args) => ({ routineId: args.routineId }),
      async execute({ routineId, name, prompt, active, notify, ...timing }, permit, context) {
        const botId = await threadBot(context);
        context.redeem(permit);
        const routines = await schedules.list(context.userId);
        if (!ownRoutines(routines, botId).some((row) => row.id === routineId.toLowerCase())) return { error: "not_found" };
        return scheduleOutcome(async () => scheduleSummary(await schedules.update(context.userId, routineId, { name, prompt, enabled: active, notify, ...scheduleTiming(timing) })));
      },
    }),
    defineTool({
      surfaces: ["chat", "routine", "group"],
      area: "schedules",
      name: "schedule_list",
      description: "List this bot's schedules (routines), enabled and disabled.",
      inputSchema: z.object({}).strict(),
      exposure: "deferred",
      intent: "read",
      describe: () => ({}),
      async execute(_args, permit, context) {
        const botId = await threadBot(context);
        context.redeem(permit);
        return { routines: ownRoutines(await schedules.list(context.userId), botId).map(scheduleSummary) };
      },
    }),
    defineTool({
      surfaces: ["chat", "routine", "group"],
      area: "schedules",
      name: "schedule_cancel",
      description: "Cancel (delete) one of this bot's schedules by routineId, or by its exact name.",
      inputSchema: z
.object({
          routineId: z.string().uuid().optional().describe("ID from schedule_list. Supply either this or name."),
          name: z.string().trim().min(1).max(200).optional().describe("Exact name from schedule_list. Supply either this or routineId."),
        })
        .strict()
        .refine((args) => (args.routineId === undefined) !== (args.name === undefined), "give routineId or name"),
      exposure: "deferred",
      guidance: ["Schedules belong to the current bot. Use schedule_list to inspect existing schedules before changing them; use the returned routineId when names are ambiguous. Routine runs cannot update schedules."],
      intent: "write",
      describe: (args) => (args.routineId ? { routineId: args.routineId } : {}),
      async execute(args, permit, context) {
        const botId = await threadBot(context);
        const matches = ownRoutines(await schedules.list(context.userId), botId).filter((schedule) => args.routineId ? schedule.id === args.routineId.toLowerCase() : schedule.name === args.name);
        if (matches.length === 0) return { error: "not_found: no such schedule for this bot" };
        if (matches.length > 1) return { error: "ambiguous: several schedules have this name; give routineId" };
        context.redeem(permit);
        return scheduleOutcome(async () => { await schedules.remove(context.userId, matches[0]!.id); return { cancelled: true, routineId: matches[0]!.id, name: matches[0]!.name }; });
      },
    }),
  ];
}

import { z } from "zod";
import {
  CHANNEL_CREATE_ROUTINE_TOOL, CHANNEL_DELETE_ROUTINE_TOOL, CHANNEL_LIST_ROUTINES_TOOL, CHANNEL_UPDATE_ROUTINE_TOOL, type Schedule,
} from "@ownbot/contracts";
import { getChannelForUser } from "@ownbot/db";
import { createScheduleService } from "../../services/schedules.ts";
import { defineTool } from "../define-tool.ts";
import { ToolRefusedError, type ToolContext } from "../types.ts";
import { groupTask } from "./channel-settings.ts";
import { scheduleOutcome, scheduleSummary, scheduleTiming, timingFields, timingModes, validTiming } from "./schedule.ts";

// Group routines share the name and instruction bounds of a bot's private routines.
const routineName = z.string().trim().min(1).max(200);
const routineInstruction = z.string().trim().min(1).max(16_384);
const routineId = z.string().uuid().describe("Id of a group routine, as channel_list_routines returns it.");

const CreateInputSchema = z.object({
  name: routineName.describe("Short title people see in the group's routine list."),
  instruction: routineInstruction.describe("What the assigned bot should do each time the routine fires."),
  memberAgentId: z.string().uuid().optional().describe("Group member that carries out each run. Defaults to you."),
  active: z.boolean().optional().describe("Set false to create the routine paused."),
  ...timingFields,
}).strict().refine((args) => timingModes(args) === 1 && validTiming(args), "Choose exactly one timing: cron, every with unit, runAt, delayMinutes or delaySeconds");

const UpdateInputSchema = z.object({
  routineId,
  name: routineName.optional().describe("New title."),
  instruction: routineInstruction.optional().describe("New instruction for future runs."),
  active: z.boolean().optional().describe("true resumes the routine, false pauses it."),
  ...timingFields,
}).strict().refine((args) => Object.keys(args).length > 1 && timingModes(args) <= 1 && validTiming(args), "Change at least one field and give at most one timing");

/** A routine as the group sees it: the schedule fields plus the member that runs it. */
const groupSummary = (schedule: Schedule) => ({ ...scheduleSummary(schedule), memberAgentId: schedule.botId });

/** Routines of the task's group only; a private routine or another group's id is never found. */
async function groupRoutines(context: ToolContext, channelId: string): Promise<Schedule[]> {
  const all = await createScheduleService(context.db).list(context.userId);
  return all.filter((row) => row.channelId === channelId);
}

async function findGroupRoutine(context: ToolContext, channelId: string, id: string): Promise<Schedule> {
  const routine = (await groupRoutines(context, channelId)).find((row) => row.id === id.toLowerCase());
  if (!routine) throw new ToolRefusedError("This group has no routine with that id. Call channel_list_routines first.");
  return routine;
}

export const channelListRoutines = defineTool({
  surfaces: ["group"],
  area: "bots",
  name: CHANNEL_LIST_ROUTINES_TOOL,
  description: "Show the routines that post scheduled requests into this group, including paused ones.",
  inputSchema: z.object({}).strict(),
  intent: "read",
  describe: (_args, context) => ({ threadId: context.threadId }),
  async execute(_args, permit, context) {
    const task = await groupTask(context, true);
    context.redeem(permit);
    return { routines: (await groupRoutines(context, task.channelId)).map(groupSummary) };
  },
});

export const channelCreateRoutine = defineTool({
  surfaces: ["group"],
  area: "bots",
  name: CHANNEL_CREATE_ROUTINE_TOOL,
  description: "Set up a routine that sends a request into this group on a schedule, handled by you or by another member. Give one timing: cron (optional timezone and startAt), every with unit, runAt, delayMinutes or delaySeconds.",
  inputSchema: CreateInputSchema,
  intent: "write",
  describe: (_args, context) => ({ threadId: context.threadId }),
  async execute({ name, instruction, memberAgentId, active, ...timing }, permit, context) {
    const task = await groupTask(context, true);
    const botId = memberAgentId?.toLowerCase() ?? task.recipientBotId;
    const channel = await getChannelForUser(context.db, { userId: context.userId, channelId: task.channelId });
    if (!channel?.members.some((member) => member.botId === botId)) {
      throw new ToolRefusedError("Pick a bot that belongs to this group; list_channels shows its members.");
    }
    context.signal.throwIfAborted();
    context.redeem(permit);
    const schedules = createScheduleService(context.db);
    return scheduleOutcome(async () => {
      const created = await schedules.create(context.userId, { botId, channelId: task.channelId, name, prompt: instruction, ...scheduleTiming(timing) });
      return groupSummary(active === false ? await schedules.update(context.userId, created.id, { enabled: false }) : created);
    });
  },
});

export const channelUpdateRoutine = defineTool({
  surfaces: ["group"],
  area: "bots",
  name: CHANNEL_UPDATE_ROUTINE_TOOL,
  description: "Rename, re-word, pause, resume or retime one of this group's routines. Fields you leave out stay as they are.",
  inputSchema: UpdateInputSchema,
  intent: "write",
  describe: (args) => ({ routineId: args.routineId }),
  async execute({ routineId: id, name, instruction, active, ...timing }, permit, context) {
    const task = await groupTask(context, true);
    const routine = await findGroupRoutine(context, task.channelId, id);
    context.signal.throwIfAborted();
    context.redeem(permit);
    const changes = { name, prompt: instruction, enabled: active, ...scheduleTiming(timing) };
    return scheduleOutcome(async () => groupSummary(await createScheduleService(context.db).update(context.userId, routine.id, changes)));
  },
});

export const channelDeleteRoutine = defineTool({
  surfaces: ["group"],
  area: "bots",
  name: CHANNEL_DELETE_ROUTINE_TOOL,
  description: "Remove one of this group's routines for good. Pausing with channel_update_routine keeps it instead.",
  inputSchema: z.object({ routineId }).strict(),
  intent: "write",
  describe: (args) => ({ routineId: args.routineId }),
  async execute({ routineId: id }, permit, context) {
    const task = await groupTask(context, true);
    const routine = await findGroupRoutine(context, task.channelId, id);
    context.signal.throwIfAborted();
    context.redeem(permit);
    return scheduleOutcome(async () => {
      await createScheduleService(context.db).remove(context.userId, routine.id);
      return { deleted: true as const, routineId: routine.id, name: routine.name };
    });
  },
});

import { z } from "zod";
import { BOT_WAIT_LIMIT, type BotWaitRow, closeBotWait, listBotWaits, openBotWait } from "@ownbot/db";
import { defineTool } from "../define-tool.ts";
import { ToolRefusedError } from "../types.ts";

const NOTE_LIMIT = 2_000;
const WAIT_WARNING_SLOTS = 4;
const END_TURN = "Finish this turn now. Use close_wait when the work is settled.";

/** Compact projection shared by listing and capacity feedback. */
const summary = (wait: BotWaitRow) => ({
  waitId: wait.id, note: wait.note, openedAt: wait.createdAt.toISOString(), routineId: wait.scheduleId, wokenAt: wait.wokenAt?.toISOString() ?? null,
});

export const awaitEvent = defineTool({
  surfaces: ["chat", "routine", "group"],
  area: "schedules",
  name: "await_event",
  exposure: "deferred",
  description: "Pause the current request until a personal routine runs. Record what should be checked on resumption. A webhook that triggers the routine can resume the request too.",
  inputSchema: z.object({
    note: z.string().trim().min(1).max(NOTE_LIMIT),
    routineId: z.string().uuid().optional(),
  }).strict(),
  intent: "write",
  describe: (args, context) => ({ threadId: context.threadId, ...(args.routineId ? { routineId: args.routineId.toLowerCase() } : {}) }),
  async execute(args, permit, context) {
    context.signal.throwIfAborted();
    context.redeem(permit);
    const result = await openBotWait(context.db, {
      userId: context.userId, botId: context.botId, threadId: context.threadId, runId: context.runId, note: args.note,
      ...(args.routineId ? { scheduleId: args.routineId.toLowerCase() } : {}),
    });
    switch (result.status) {
      case "task_thread":
        throw new ToolRefusedError("Use task_continue to wait in a task.");
      case "group_thread":
        throw new ToolRefusedError("Open a wait from a private chat with this bot.");
      case "no_request":
        throw new ToolRefusedError("There is no user request to pause.");
      case "no_routine":
        throw new ToolRefusedError("Set up a personal routine to resume this work.");
      case "routine_not_found":
        throw new ToolRefusedError("Choose an available personal routine for this bot.");
      case "limit":
        return { error: "limit", waits: result.waits.map(summary) };
      case "continued":
        return {
          waitIds: result.waits.map((wait) => wait.id),
          note: `The existing waits remain pending for their next matching routine. ${END_TURN}`,
        };
      case "opened": {
        const remaining = BOT_WAIT_LIMIT - result.open;
        return {
          waitId: result.wait.id,
          openWaits: result.open,
          limit: BOT_WAIT_LIMIT,
          ...(remaining <= WAIT_WARNING_SLOTS ? {
            nearLimit: `Open wait slots left: ${remaining}. Close settled waits before adding more.`,
          } : {}),
          wakes: result.wait.scheduleId ? `Personal routine ${result.wait.scheduleId}` : "Any personal routine for this bot",
          next: END_TURN,
        };
      }
    }
  },
});

export const listWaits = defineTool({
  surfaces: ["chat", "routine", "group"],
  area: "schedules",
  name: "list_waits",
  exposure: "deferred",
  description: "Find this bot's pending waits and their notes, routine bindings, and last wake times.",
  inputSchema: z.object({}).strict(),
  intent: "read",
  describe: (_args, context) => ({ threadId: context.threadId }),
  async execute(_args, permit, context) {
    context.redeem(permit);
    return { limit: BOT_WAIT_LIMIT, waits: (await listBotWaits(context.db, { userId: context.userId, botId: context.botId })).map(summary) };
  },
});

export const closeWait = defineTool({
  surfaces: ["chat", "routine", "group"],
  area: "schedules",
  name: "close_wait",
  exposure: "deferred",
  description: "Remove one pending wait once the request is complete or no longer needs a follow-up.",
  inputSchema: z.object({ waitId: z.string().uuid() }).strict(),
  intent: "write",
  describe: (args, context) => ({ threadId: context.threadId, waitId: args.waitId.toLowerCase() }),
  async execute(args, permit, context) {
    context.signal.throwIfAborted();
    context.redeem(permit);
    const waitId = args.waitId.toLowerCase();
    if (!await closeBotWait(context.db, { userId: context.userId, botId: context.botId, id: waitId })) {
      throw new ToolRefusedError("No pending wait with that ID. Check list_waits for available IDs.");
    }
    return { closed: waitId };
  },
});

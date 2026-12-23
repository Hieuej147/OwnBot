import { BOT_TASK_OPEN_LIMIT, TaskContinueInputSchema, TaskCreateToolInputSchema, TaskUpdateInputSchema } from "@ownbot/contracts";
import { createTask, getTask, getTaskContinuationReceipt, hasTaskProgressReceipt, requestTaskContinuation, writeTaskProgress } from "@ownbot/db";
import { defineTool } from "../define-tool.ts";
import { ToolRefusedError, type ToolCallContext, type ToolEffect } from "../types.ts";

/** Where work belongs. Tools are the default; a task is for work the person would not wait for in the chat. */
const TASK_OR_REPLY = [
  "Choose where work belongs before you start:",
  "- Reply directly when you already know the answer.",
  "- Use your other tools in this reply for ordinary work: a web search, reading or editing a few files, running a command, a short comparison. Several tool calls do not make it a task.",
  "- Use task_create only for work that is both large and separate: many dependent steps, deliverables the person will review later, or a long run they would not wait for. Also use it when the person asks for a task or wants the work done in the background.",
  "If you are unsure, do the work in this reply. If it turns out much larger than expected, create one task for the remaining work and include what you have found. Keep one goal in one task.",
  "A task cannot see this chat, so its brief must contain all necessary context. Tell the person in one line what you started or saved, then continue the conversation.",
  "A task can continue over several days.",
].join("\n");

export const taskCreate = defineTool({
  surfaces: ["chat", "routine", "group"],
  area: "tasks", exposure: "deferred",
  name: "task_create",
  description: "Start large, multi-step work in its own task, for this bot or another bot the person can use. Do not use it for work you can finish in this reply, even with several tool calls. Give each task a complete brief because it cannot see this chat. Set start to false to suggest work for later. During a routine, create a task only for concrete follow-up.",
  guidance: [TASK_OR_REPLY],
  inputSchema: TaskCreateToolInputSchema,
  intent: "write",
  describe: ({ botId }, context) => ({ botId: botId ?? context.botId }),
  async recoverCommitted(context, effect) {
    const task = await getTask(context.db, { userId: context.userId, taskId: effect.id });
    return task && { taskId: task.id, threadId: task.threadId };
  },
  async execute(args, permit, context) {
    context.signal.throwIfAborted();
    context.redeem(permit);
    const { db, userId, threadId, runId, botId, effect } = context;
    if (!effect) throw new ToolRefusedError("Task creation needs a recorded effect.");
    const task = await createTask(db, {
      title: args.title, text: args.brief, start: args.start, userId, botId: args.botId?.toLowerCase() ?? botId, fromRun: { userId, threadId, runId },
      effectId: effect.id, ...(effect.lease ? { lease: effect.lease } : {}),
    });
    if (!task) throw new ToolRefusedError(`This run cannot create a task for that bot. External agents cannot run tasks. Task execution threads cannot create tasks. Bots keep at most ${BOT_TASK_OPEN_LIMIT} open or saved tasks.`);
    return { taskId: task.id, threadId: task.threadId };
  },
});

async function recoverProgress(context: Pick<ToolCallContext, "db" | "userId" | "threadId" | "runId">, effect: ToolEffect) {
  if (await hasTaskProgressReceipt(context.db, context, effect.id)) return { recorded: true };
}

export const taskUpdate = defineTool({
  surfaces: ["chat", "task", "routine", "group"],
  area: "tasks", exposure: "deferred",
  name: "task_update",
  description: "Update the current task's summary, or add a note the person can read in Updates.",
  inputSchema: TaskUpdateInputSchema,
  intent: "write",
  describe: (_args, context) => ({ threadId: context.threadId }),
  recoverCommitted: recoverProgress,
  async execute(args, permit, context) {
    context.signal.throwIfAborted();
    context.redeem(permit);
    if (!context.effect || !await writeTaskProgress(context.db, context, args, context.effect)) {
      throw new ToolRefusedError("Only a run in an open task can update its progress.");
    }
    return { recorded: true };
  },
});

function continuationResult(at: Date) {
  return { continueAt: at.toISOString(), instruction: "Finish this turn now." };
}

export const taskContinue = defineTool({
  surfaces: ["chat", "task", "routine", "group"],
  area: "tasks", exposure: "deferred",
  name: "task_continue",
  description: "Schedule a new turn in this task. Supply the delay in minutes and what to do on waking. You can also record a progress note. Use this when work truly has to wait or cannot fit in the current run.",
  inputSchema: TaskContinueInputSchema,
  intent: "write",
  describe: (_args, context) => ({ threadId: context.threadId }),
  async recoverCommitted(context, effect) {
    const at = await getTaskContinuationReceipt(context.db, context, effect.id);
    return at && continuationResult(at);
  },
  async execute(args, permit, context) {
    context.signal.throwIfAborted();
    context.redeem(permit);
    const at = context.effect && await requestTaskContinuation(context.db, context, args, context.effect);
    if (!at) throw new ToolRefusedError("Only a run in an open task can schedule a continuation.");
    return continuationResult(at);
  },
});

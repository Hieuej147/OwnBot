import { BOT_TASK_OPEN_LIMIT, TaskCreateToolInputSchema, TaskUpdateInputSchema } from "@ownbot/contracts";
import { createTask, getTask, hasTaskProgressReceipt, writeTaskProgress } from "@ownbot/db";
import { defineTool } from "../define-tool.ts";
import { ToolRefusedError, type ToolCallContext, type ToolEffect } from "../types.ts";

export const taskCreate = defineTool({
  name: "task_create",
  description: "Start long or independent work in its own task, for this bot or another bot the person can use. Answer short questions directly. Give each task a complete brief because it cannot see this chat. Set start to false to suggest work for later. During a routine, create a task only for concrete follow-up.",
  guidance: ["Use task_create for work that takes time or can run independently. Answer short questions in the chat. Include all necessary context in each task brief because the task cannot see this chat. Tell the person in one line what you started or saved, then continue the conversation."],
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
    if (!task) throw new ToolRefusedError(`This run cannot create a task for that bot. A task made by a bot or routine cannot make more tasks, and bots keep at most ${BOT_TASK_OPEN_LIMIT} open or saved tasks.`);
    return { taskId: task.id, threadId: task.threadId };
  },
});

async function recoverProgress(context: Pick<ToolCallContext, "db" | "userId" | "threadId" | "runId">, effect: ToolEffect) {
  if (await hasTaskProgressReceipt(context.db, context, effect.id)) return { recorded: true };
}

export const taskUpdate = defineTool({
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

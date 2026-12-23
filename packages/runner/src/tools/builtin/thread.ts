import { z } from "zod";
import { THREAD_TITLE_MAX_LENGTH } from "@ownbot/contracts";
import { renameThread } from "@ownbot/db";
import { defineTool } from "../define-tool.ts";

export const renameCurrentThread = defineTool({
  surfaces: ["chat", "routine", "group"],
  area: "history",
  name: "rename_thread",
  description: "Rename the current conversation. Only this conversation can be renamed.",
  inputSchema: z.object({
    title: z.string().trim().min(1).max(THREAD_TITLE_MAX_LENGTH).describe("New title shown for this conversation."),
  }).strict(),
  intent: "write",
  // The thread is the run's own, from the server: the model never names one.
  describe: (_args, context) => ({ threadId: context.threadId }),
  async execute(args, permit, context) {
    context.redeem(permit);
    const thread = await renameThread(context.db, {
      threadId: context.threadId,
      userId: context.userId,
      title: args.title,
      fromBot: true,
    });
    if (!thread) throw new Error("the thread is gone or archived");
    return { title: thread.title };
  },
});

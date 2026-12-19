import { and, eq, isNull } from "drizzle-orm";
import { ExecutionIntentSchema, type RunScope } from "@ownbot/contracts";
import type { Db, DbTransaction } from "../client.ts";
import { bots, runs, threads } from "../schema.ts";
import { ensureLocalBotInbox } from "./bot-deliveries.ts";
import { storeExecutionIntent } from "./execution-intents.ts";
import { createThread } from "./threads.ts";

/**
 * Queues a new bot's first turn: a setup message only the bot sees, in its
 * main chat (a CLI bot's inbox, else a new chat). A worker plays it like any queued run. Undefined
 * when the bot is not the user's, is archived, or its chat already has a message.
 */
export async function queueBotWelcome(db: Db | DbTransaction, input: { userId: string; botId: string; text: string }): Promise<RunScope | undefined> {
  const [bot] = await db.select().from(bots).where(and(eq(bots.userId, input.userId), eq(bots.id, input.botId), isNull(bots.archivedAt)));
  if (!bot) return undefined;
  const thread = bot.runtimeKind === "cli"
    ? await ensureLocalBotInbox(db, { userId: input.userId, botId: bot.id })
    : await createThread(db, { userId: input.userId, botId: bot.id, title: null });
  if (!thread) return undefined;
  return db.transaction(async (tx) => {
    const [locked] = await tx.select({ head: threads.headMessageId }).from(threads)
      .where(and(eq(threads.userId, input.userId), eq(threads.id, thread.id))).for("update");
    // Only a fresh chat gets the welcome; a repeat (or a chat the person already used) gets none.
    if (!locked || locked.head !== null) return undefined;
    const [busy] = await tx.select({ id: runs.id }).from(runs).where(eq(runs.threadId, thread.id)).limit(1);
    if (busy) return undefined;
    const scope = { userId: input.userId, threadId: thread.id, runId: crypto.randomUUID() };
    await tx.insert(runs).values({ id: scope.runId, threadId: thread.id, initiator: "person", status: "queued" });
    await storeExecutionIntent(tx, scope, ExecutionIntentSchema.parse({
      version: 1,
      bot: {
        id: bot.id, instructions: bot.runtimeKind === "agui_remote" ? "" : bot.instructions, modelId: bot.modelId, runtimeKind: bot.runtimeKind, provider: bot.provider,
        runtimeEndpointUrl: bot.runtimeEndpointUrl, thinkingLevel: bot.thinkingLevel, reasoningDisplay: bot.reasoningDisplay, memberEdited: bot.memberEdited,
      },
      initiator: "person", continuesRoutine: false,
      userMessages: [{ id: crypto.randomUUID(), text: input.text, setup: true }],
      resume: null, resumed: [], remote: [], admitted: false,
    }));
    return scope;
  });
}

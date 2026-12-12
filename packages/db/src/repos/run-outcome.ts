import { and, eq, sql } from "drizzle-orm";
import { PROVIDER_RUN_ERROR_MESSAGES as provider } from "@ownbot/contracts";
import { events, routineTasks, schedules } from "../schema.ts";
import { stageBackgroundJob } from "./job-outbox.ts";
import type { DbTransaction } from "../client.ts";
import type { Run } from "../schema.ts";
import { stageChatQueue } from "./chat-queue.ts";
import { stageBotReply } from "./bot-deliveries.ts";
import { stageChannelTaskResult } from "./channel-tasks.ts";

/**
 * Stages queued chat work, private bot replies and channel task results. Every terminal writer calls this in the transaction that ends the run.
 */
export async function stageRunOutcome(tx: DbTransaction, userId: string, run: Run): Promise<void> {
  if (run.taskId && (run.status === "failed" || run.status === "completed")) {
    const [routine] = await tx.select({ failures: schedules.accountFailures }).from(routineTasks)
      .innerJoin(schedules, and(eq(schedules.id, routineTasks.scheduleId), eq(schedules.userId, userId)))
      .where(and(eq(routineTasks.id, run.taskId), eq(routineTasks.threadId, run.threadId), eq(routineTasks.userId, userId)));
    if (routine) {
      const [error] = run.status === "failed" ? await tx.select({ message: sql<string>`${events.payload}->>'message'` }).from(events)
        .where(and(eq(events.threadId, run.threadId), eq(events.runId, run.id), eq(events.type, "RUN_ERROR"), sql`${events.payload}->>'code' = 'provider'`)).orderBy(events.seq).limit(1) : [];
      const accountErrors: string[] = [provider.signIn, provider.limit, provider.model];
      const transientErrors: string[] = [provider.rateLimit, provider.unavailable];
      const action = error && accountErrors.includes(error.message) ? "backoff"
        : error && !run.retryOfRunId && transientErrors.includes(error.message) ? "retry"
        : run.status === "completed" && routine.failures > 0 ? "clear" : null;
      if (action) await stageBackgroundJob(tx, { job: { name: "routine.recover", payload: { userId, threadId: run.threadId, runId: run.id, action } },
        availableAt: new Date((run.finishedAt ?? new Date()).getTime() + (action === "retry" ? 12 * 60_000 : 0)) });
    }
  }
  await stageChatQueue(tx, { userId, threadId: run.threadId, runId: run.id });
  await stageBotReply(tx, userId, run);
  await stageChannelTaskResult(tx, userId, run);
}

import type { RunActivitySource } from "@ownbot/contracts";
import { currentChannelTask, getRunForThreadUser, getThreadTask, type Db } from "@ownbot/db";

/** Where a run comes from, for its motion: a routine, or work another bot or a group handed over. */
export async function activeRunSource(db: Db, scope: { userId: string; threadId: string; runId: string }): Promise<RunActivitySource | undefined> {
  const [run, group, task] = await Promise.all([
    getRunForThreadUser(db, scope), currentChannelTask(db, scope), getThreadTask(db, scope),
  ]);
  if (run?.initiator === "routine" || run?.taskId || group?.rootInitiator === "routine" || task?.source === "routine") return "routine";
  if (group || task?.source === "bot" || run?.botMessage) return "handoff";
}

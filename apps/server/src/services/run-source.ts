import type { RunActivitySource } from "@ownbot/contracts";
import { currentChannelTask, getRunForThreadUser, getThreadTask, type Db } from "@ownbot/db";

/** Where a run comes from, for its motion (a routine, or work another bot or a group handed over), and when it was created. */
export async function activeRunDetails(db: Db, scope: { userId: string; threadId: string; runId: string }): Promise<{ source?: RunActivitySource; startedAt?: Date }> {
  const [run, group, task] = await Promise.all([
    getRunForThreadUser(db, scope), currentChannelTask(db, scope), getThreadTask(db, scope),
  ]);
  const startedAt = run ? { startedAt: run.createdAt } : {};
  if (run?.initiator === "routine" || run?.taskId || group?.rootInitiator === "routine" || task?.source === "routine") return { source: "routine", ...startedAt };
  if (group || task?.source === "bot" || run?.botMessage) return { source: "handoff", ...startedAt };
  return startedAt;
}

/** Where a run comes from, for its motion: a routine, or work another bot or a group handed over. */
export async function activeRunSource(db: Db, scope: { userId: string; threadId: string; runId: string }): Promise<RunActivitySource | undefined> {
  return (await activeRunDetails(db, scope)).source;
}

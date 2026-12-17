import { and, eq, isNull, sql } from "drizzle-orm";
import { publishChanges, type Db, type DbTransaction } from "../client.ts";
import { tasks, taskUpdates } from "../schema.ts";

export function publishTasksChange(tx: DbTransaction, userId: string): Promise<void> {
  return publishChanges(tx, [{ userIds: [userId], change: { topic: "tasks" } }]);
}

export function taskThreadScope(scope: { userId: string; threadId: string }) {
  return and(eq(tasks.userId, scope.userId), eq(tasks.executionThreadId, scope.threadId));
}

export async function getThreadTask(db: Db | DbTransaction, scope: { userId: string; threadId: string }) {
  const [task] = await db.select().from(tasks).where(taskThreadScope(scope));
  return task;
}

export async function recordTaskThreadActivity(tx: DbTransaction, scope: { userId: string; threadId: string }): Promise<void> {
  const [task] = await tx.update(tasks).set({ lastActivityAt: sql`clock_timestamp()` })
    .where(taskThreadScope(scope)).returning({ id: tasks.id });
  if (task) await publishTasksChange(tx, scope.userId);
}

/** A new human reply in the transcript takes an outstanding proposal back into work. */
export async function reopenTaskForReply(tx: DbTransaction, scope: { userId: string; threadId: string }): Promise<void> {
  const [task] = await tx.update(tasks).set({ state: "open", updatedAt: sql`clock_timestamp()` })
    .where(and(taskThreadScope(scope), eq(tasks.state, "review"), isNull(tasks.archivedAt))).returning();
  if (!task) return;
  await tx.insert(taskUpdates).values({
    userId: scope.userId, taskId: task.id, executionThreadId: scope.threadId, kind: "reopened", text: "Reopened by a reply.",
  });
}

export async function taskThreadIsClosed(db: Db | DbTransaction, scope: { userId: string; threadId: string }) {
  const task = await getThreadTask(db, scope);
  return Boolean(task && (task.archivedAt || task.state === "done" || task.state === "cancelled"));
}

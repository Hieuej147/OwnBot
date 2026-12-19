import { and, eq, gt, isNotNull, isNull, or, sql } from "drizzle-orm";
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

/** The thread lock orders accepted replies and decisions. */
export async function reopenTaskForReply(tx: DbTransaction, scope: { userId: string; threadId: string }): Promise<void> {
  const [reset] = await tx.update(tasks).set({
    automaticRunId: null, continuationCount: 0, noProgressCount: 0, continuationPause: null,
  }).where(and(taskThreadScope(scope), isNull(tasks.archivedAt), or(
    gt(tasks.continuationCount, 0), isNotNull(tasks.continuationPause),
  ))).returning({ id: tasks.id });
  const [task] = await tx.update(tasks).set({ state: "open", updatedAt: sql`clock_timestamp()` })
    .where(and(taskThreadScope(scope), eq(tasks.state, "done"), isNull(tasks.archivedAt))).returning();
  if (!task) {
    if (reset) await recordTaskThreadActivity(tx, scope);
    return;
  }
  await tx.insert(taskUpdates).values({
    userId: scope.userId, taskId: task.id, executionThreadId: scope.threadId, kind: "reopened", text: "Reopened by a reply.",
  });
  await recordTaskThreadActivity(tx, scope);
}

export async function taskThreadIsClosed(db: Db | DbTransaction, scope: { userId: string; threadId: string }, humanReply = false) {
  const task = await getThreadTask(db, scope);
  return Boolean(task && (task.archivedAt || task.state === "saved" || (task.state === "done" && !humanReply)));
}

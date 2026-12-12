import { inArray, type SQL } from "drizzle-orm";
import { publishChanges, type DbTransaction } from "../client.ts";
import { threads } from "../schema.ts";

/** Build a hint from a thread row read in the writer's transaction. */
export function threadChange(thread: { id: string; userId: string }) {
  return { userIds: [thread.userId], change: { topic: "thread" as const, id: thread.id } };
}

export async function publishThreadChanges(tx: DbTransaction, threadIds: readonly string[]): Promise<void> {
  if (!threadIds.length) return;
  await publishThreadChangesWhere(tx, inArray(threads.id, [...new Set(threadIds)]));
}

export async function publishThreadChangesWhere(tx: DbTransaction, where: SQL): Promise<void> {
  const owners = await tx.select({ id: threads.id, userId: threads.userId }).from(threads).where(where);
  await publishChanges(tx, owners.map(threadChange));
}

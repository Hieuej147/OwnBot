import { and, asc, eq, isNotNull, sql } from "drizzle-orm";
import type { DbTransaction } from "../client.ts";
import { channelTasks } from "../schema.ts";
import { stageBackgroundJob } from "./job-outbox.ts";

export function hasResourceReservations(resources: readonly string[]): boolean {
  return resources.some((resource) => resource === "browser" || resource.startsWith("workspace:"));
}

/** Browser and workspace folders reserve resources. Host and an empty declaration reserve nothing. */
export function resourcesConflict(left: readonly string[], right: readonly string[]): boolean {
  return left.some((resource) => {
    if (resource === "browser") return right.includes(resource);
    if (!resource.startsWith("workspace:")) return false;
    return right.some((other) => other.startsWith("workspace:") && (
      resource === other || resource.startsWith(folderPrefix(other)) || other.startsWith(folderPrefix(resource))
    ));
  });
}

function folderPrefix(resource: string): string {
  return resource.endsWith("/") ? resource : `${resource}/`;
}

/** After taking the channel lock, serialize the owner's admissions and releases across channels. */
export async function lockChannelScheduling(tx: DbTransaction, userId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`channel-scheduling:${userId}`}, 0))`);
}

export async function wakeResourceWaiters(tx: DbTransaction, userId: string, resources: readonly string[]): Promise<void> {
  if (!hasResourceReservations(resources)) return;
  const waiting = await tx.select({ id: channelTasks.id, resources: channelTasks.resources }).from(channelTasks).where(and(
    eq(channelTasks.userId, userId), eq(channelTasks.status, "queued"), isNotNull(channelTasks.resourceWaitStartedAt),
  )).orderBy(asc(channelTasks.resourceWaitStartedAt), asc(channelTasks.id));
  const availableAt = new Date();
  for (const task of waiting) {
    if (!resourcesConflict(task.resources, resources)) continue;
    await stageBackgroundJob(tx, { job: { name: "channel.task", payload: { userId, taskId: task.id } }, availableAt });
  }
}

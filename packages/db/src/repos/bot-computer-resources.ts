import { computerResourceIdle, type ComputerResource } from "@ownbot/contracts";
import { and, eq, sql } from "drizzle-orm";
import type { Db, DbTransaction } from "../client.ts";
import { botComputerResources, runs, tasks, threads } from "../schema.ts";
import { liveRun } from "./run-fence.ts";

type Computer = { userId: string; botId: string; generation: number };
type ResourceRow = typeof botComputerResources.$inferSelect;
export type ComputerResourceClaim = Pick<ResourceRow, "userId" | "botId" | "resource" | "generation" | "confirmedViews"> & {
  operationId: string;
  changed: boolean;
};
export type ComputerResourceRequest = {
  name: ComputerResource;
  threadId: string;
  runId: string;
  operationId: string;
  leaseMs: number;
  now(): Date;
  signal: AbortSignal;
};
export type ComputerResourceInUse = { kind: "in_use"; title: string | null };

const resourceKey = (scope: { userId: string; botId: string; resource: ComputerResource }) => and(
  eq(botComputerResources.userId, scope.userId), eq(botComputerResources.botId, scope.botId),
  eq(botComputerResources.resource, scope.resource),
);

function resourceRun(tx: DbTransaction, computer: Computer, scope: { threadId: string; runId: string }) {
  return tx.select({
    title: sql<string | null>`left(coalesce(${tasks.title}, ${threads.title}), 160)`,
    live: sql<boolean>`${liveRun()}`,
  }).from(runs)
    .innerJoin(threads, and(eq(threads.id, runs.threadId), eq(threads.userId, computer.userId), eq(threads.botId, computer.botId)))
    .leftJoin(tasks, and(eq(tasks.executionThreadId, threads.id), eq(tasks.userId, threads.userId)))
    .where(and(eq(runs.threadId, scope.threadId), eq(runs.id, scope.runId)));
}

/** The caller has already checked access and locked the computer. Take no session while waiting. */
export async function checkComputerResource(tx: DbTransaction, computer: Computer, request: ComputerResourceRequest):
  Promise<{ previous?: ResourceRow } | ComputerResourceInUse | "busy" | "not_found"> {
  const now = request.now();
  request.signal.throwIfAborted();
  const [caller] = await resourceRun(tx, computer, request);
  if (!caller?.live) return "not_found";
  const [previous] = await tx.select().from(botComputerResources)
    .where(resourceKey({ ...computer, resource: request.name }));
  if (!previous || previous.generation !== computer.generation) return { previous };
  const active = previous.leaseUntil !== null && previous.leaseUntil > now;
  if (previous.runId === request.runId && previous.threadId === request.threadId) {
    // Like the broker, refuse overlapping dispatches. Sequential calls keep the run's hold.
    return active ? "busy" : { previous };
  }
  if (!active && computerResourceIdle(request.name, previous.lastUsedAt, now)) return { previous };
  const [holder] = await resourceRun(tx, computer, previous);
  return active || holder?.live ? { kind: "in_use", title: holder?.title ?? null } : { previous };
}

/** Commit alongside admission once the tool can proceed. */
export async function holdComputerResource(tx: DbTransaction, computer: Computer, request: ComputerResourceRequest, previous?: ResourceRow):
  Promise<ComputerResourceClaim> {
  request.signal.throwIfAborted();
  const now = request.now();
  const changed = previous !== undefined && (previous.generation !== computer.generation ||
    previous.threadId !== request.threadId || previous.runId !== request.runId);
  const values = {
    generation: computer.generation, threadId: request.threadId, runId: request.runId,
    lastUsedAt: now, leaseUntil: new Date(now.getTime() + request.leaseMs), operationId: request.operationId,
    confirmedViews: changed ? [] : previous?.confirmedViews ?? null,
  };
  const key = { userId: computer.userId, botId: computer.botId, resource: request.name };
  await tx.insert(botComputerResources).values({ ...key, ...values }).onConflictDoUpdate({
    target: [botComputerResources.userId, botComputerResources.botId, botComputerResources.resource], set: values,
  });
  return { ...key, generation: computer.generation, operationId: request.operationId, changed, confirmedViews: values.confirmedViews };
}

export async function finishComputerResource(db: Db, claim: ComputerResourceClaim, now: Date): Promise<void> {
  await db.update(botComputerResources).set({
    operationId: null, leaseUntil: null, lastUsedAt: now, confirmedViews: claim.confirmedViews,
  }).where(and(resourceKey(claim), eq(botComputerResources.generation, claim.generation), eq(botComputerResources.operationId, claim.operationId)));
}

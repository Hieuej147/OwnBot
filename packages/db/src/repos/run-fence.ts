import { lockActorAccess } from "./actor-access.ts";
import { and, eq, gt, isNull, or, sql } from "drizzle-orm";
import { RunLeaseSchema, type RunLease, type RunScope } from "@ownbot/contracts";
import type { DbTransaction } from "../client.ts";
import { runs, threads } from "../schema.ts";

export class RunLeaseLostError extends Error {
  constructor() { super("Run lease is no longer current"); this.name = "RunLeaseLostError"; }
}

export const ownedRun = (scope: RunScope) => and(
  eq(runs.threadId, scope.threadId), eq(runs.id, scope.runId),
  sql`exists(select 1 from ${threads} where ${threads.id} = ${runs.threadId} and ${threads.userId} = ${scope.userId})`,
);

export const liveRun = () => and(
  eq(runs.status, "running"), isNull(runs.stopRequestedAt),
  or(isNull(runs.leaseOwner), gt(runs.leaseUntil, sql`clock_timestamp()`)),
);

/** The caller already holds the thread lock before checking/locking the run. */
export async function hasRunLease(tx: DbTransaction, input: RunLease, options: { allowStop?: boolean } = {}): Promise<boolean> {
  const parsed = RunLeaseSchema.safeParse(input);
  if (!parsed.success) return false;
  const lease = parsed.data;
  if (options.allowStop === false && !await lockActorAccess(tx, lease.userId)) return false;
  const [run] = await tx.select({ id: runs.id }).from(runs).where(and(ownedRun(lease), eq(runs.status, "running"), eq(runs.leaseOwner, lease.owner), eq(runs.leaseFence, lease.fence), gt(runs.leaseUntil, sql`clock_timestamp()`), options.allowStop === false ? isNull(runs.stopRequestedAt) : undefined)).for("update");
  return !!run;
}

import { RUN_STARTUP_MEMORY_RESERVE_BYTES } from "@ownbot/contracts";
import { and, eq, gt, sql } from "drizzle-orm";
import type { DbTransaction } from "../client.ts";
import { runs } from "../schema.ts";

export type RunStartupAdmission = {
  hostId: string;
  /** Reads local memory synchronously. Called under the run-claim lock after counting reservations. */
  sample(): {
    workerAvailableBytes: number;
    heapAvailableBytes: number;
    hostAvailableBytes?: number;
    workerRecoveryMarginBytes?: number;
  };
};

/** The same transaction must record the reservation before releasing the run-claim lock. */
export async function startupMemoryRefusal(tx: DbTransaction, owner: string, startup: RunStartupAdmission) {
  const [counts] = await tx.select({
    host: sql<number>`count(*)::int`,
    worker: sql<number>`count(*) filter (where ${runs.leaseOwner} = ${owner})::int`,
  }).from(runs).where(and(
    eq(runs.status, "running"), eq(runs.startupHostId, startup.hostId), gt(runs.leaseUntil, sql`clock_timestamp()`),
  ));
  // A release after the count makes this conservative. Another claim cannot slip between count and write.
  const memory = startup.sample();
  const reserve = RUN_STARTUP_MEMORY_RESERVE_BYTES;
  const workerNeeded = (counts!.worker + 1) * reserve + (memory.workerRecoveryMarginBytes ?? 0);
  if (Math.min(memory.workerAvailableBytes, memory.heapAvailableBytes) <= workerNeeded) return "startup_worker_memory" as const;
  if (memory.hostAvailableBytes !== undefined && memory.hostAvailableBytes <= (counts!.host + 1) * reserve) return "startup_host_memory" as const;
}

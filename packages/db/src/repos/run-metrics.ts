import { inArray, sql } from "drizzle-orm";
import { LATENCY_SECONDS_BUCKETS, histogram, metric } from "@ownbot/contracts";
import type { RunLease } from "@ownbot/contracts";
import type { Db } from "../client.ts";
import { runs } from "../schema.ts";

const queueWait = histogram("ownbot_run_admit_to_dispatch_seconds", LATENCY_SECONDS_BUCKETS);
const leaseWait = histogram("ownbot_run_dispatch_to_lease_seconds", LATENCY_SECONDS_BUCKETS);
const admissionRefusals = {
  host_drain: 0,
  thread: 0,
  host_interactive_limit: 0,
  host_routine_limit: 0,
  user_routine_limit: 0,
  startup_host_memory: 0,
  startup_worker_memory: 0,
  computer_lifecycle: 0,
  computer_capacity: 0,
  computer_resource: 0,
  provider_writer: 0,
  provider_unavailable: 0,
  run_lease: 0,
};

// Attempts, including retries of the same run. Record after the admission transaction commits.
export function recordAdmissionRefusal(reason: keyof typeof admissionRefusals): void {
  admissionRefusals[reason] += 1;
}

const leaseTimes = new WeakMap<RunLease, { admitted: number; leased: number }>();

export function recordRunDispatch(lease: RunLease, admitted: Date, dispatched: number, claimMs: number): void {
  queueWait.observe(Math.max(0, dispatched - admitted.getTime()) / 1000);
  leaseWait.observe(claimMs / 1000);
  leaseTimes.set(lease, { admitted: admitted.getTime(), leased: performance.now() });
}

export function readRunLeaseTiming(lease: RunLease) {
  return leaseTimes.get(lease);
}

export function renderRunDispatchMetrics(): string {
  return queueWait.render() + leaseWait.render() + Object.entries(admissionRefusals).map(([reason, count]) =>
    metric(`ownbot_admission_${reason}_refusals_total`, "counter", count),
  ).join("");
}

export async function readRunQueueMetrics(db: Db) {
  const [row] = await db.select({
    depth: sql<number>`count(*)::int`,
    age: sql<number>`coalesce(greatest(extract(epoch from clock_timestamp() - min(${runs.createdAt})), 0), 0)::float8`,
  }).from(runs).where(inArray(runs.status, ["queued", "leased"]));
  return row!;
}

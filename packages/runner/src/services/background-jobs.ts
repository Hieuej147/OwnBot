import type { JobPublisher, JobTransaction, ReconciliationLeadership } from "@ownbot/adapter-kit";
import { JOB_OUTBOX_CHANNEL, type DatabaseHandle, type Db, type OutboxCursor, type OutboxPublication, publishJobOutboxBatch } from "@ownbot/db";
import { logEvent } from "../logging/logger.ts";

const REPAIR_MS = 5_000;
const FALLBACK_MS = 1_000;
type Pass = "pending" | "repair";

/** The worker holding reconciliation leadership publishes the job changes recorded in Postgres. */
export function createJobReconciler(input: { db: Db; publisher: JobPublisher; leadership: ReconciliationLeadership; listen?: DatabaseHandle["listen"] | undefined }) {
  let requested: Pass | undefined;
  let active: Promise<void> | undefined;
  let starting: Promise<void> | undefined;
  let stopping: Promise<void> | undefined;
  let repairTimer: ReturnType<typeof setInterval> | undefined;
  let fallbackTimer: ReturnType<typeof setInterval> | undefined;
  let subscription: Awaited<ReturnType<DatabaseHandle["listen"]>> | undefined;

  const publish = async ({ job, receipt, operation, availableAt, maxAttempts, repair }: OutboxPublication, transaction: JobTransaction) => {
    if (operation === "cancel") await input.publisher.cancel(receipt, transaction);
    else await input.publisher.enqueue({ job, receipt }, { availableAt, maxAttempts, ifMissing: repair }, transaction);
  };
  const request = (pass: Pass): Promise<void> => {
    if (stopping) return Promise.resolve();
    if (requested !== "repair") requested = pass;
    return active ??= (async () => {
      try {
        while (requested && !stopping) {
          const pendingOnly = requested === "pending";
          requested = undefined;
          if (!await input.leadership.tryAcquire()) continue;
          let cursor: OutboxCursor | null = null;
          do {
            ({ cursor } = await publishJobOutboxBatch(input.db, { cursor, pendingOnly, publish }));
          } while (cursor && !stopping);
        }
      } finally { active = undefined; }
    })();
  };
  const reportFailure = () => logEvent({ event: "queue.reconcile_failed" });
  const tick = (pass: Pass) => { void request(pass).catch(reportFailure); };

  return {
    reconcile: () => request("repair"),
    start(): Promise<void> {
      if (stopping) return stopping;
      return starting ??= (async () => {
        let connected = false;
        subscription = await input.listen?.(JOB_OUTBOX_CHANNEL, () => tick("pending"), () => {
          if (connected) tick("repair");
          connected = true;
        }).catch(() => { reportFailure(); return undefined; });
        if (stopping) return;
        if (!subscription) {
          fallbackTimer = setInterval(() => tick("pending"), FALLBACK_MS);
          fallbackTimer.unref();
        }
        repairTimer = setInterval(() => tick("repair"), REPAIR_MS);
        repairTimer.unref();
        tick("repair");
      })();
    },
    stop(): Promise<void> {
      return stopping ??= (async () => {
        clearInterval(repairTimer);
        clearInterval(fallbackTimer);
        try {
          await starting;
          await subscription?.unlisten();
        } finally {
          try { await active; } finally { await input.leadership.release(); }
        }
      })();
    },
  };
}

import type { JobPublisher, ReconciliationLeadership } from "@ownbot/adapter-kit";
import { type Db, type OutboxCursor, publishJobOutboxBatch } from "@ownbot/db";
import { logEvent } from "../logging/logger.ts";

/** The worker holding reconciliation leadership publishes the job changes recorded in Postgres. */
export function createJobReconciler(input: { db: Db; publisher: JobPublisher; leadership: ReconciliationLeadership }) {
  let cursor: OutboxCursor | null = null;
  let active: Promise<void> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let stopped = false;
  const reconcile = (): Promise<void> => {
    if (stopped) return Promise.resolve();
    if (active) return active;
    active = (async () => {
      if (!(await input.leadership.tryAcquire())) return;
      const result = await publishJobOutboxBatch(input.db, { cursor, publish: async ({ job, receipt, operation, availableAt, maxAttempts, repair }) => {
        if (operation === "cancel") await input.publisher.cancel(receipt);
        else await input.publisher.enqueue({ job, receipt }, { availableAt, maxAttempts, ifMissing: repair });
      } });
      cursor = result.cursor;
    })().finally(() => { active = undefined; });
    return active;
  };
  const tick = () => { void reconcile().catch(() => { logEvent({ event: "queue.reconcile_failed" }); }); };
  return {
    reconcile,
    start() { if (timer || stopped) return; tick(); timer = setInterval(tick, 30_000); timer.unref(); },
    async stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      timer = undefined;
      try { await active; } finally { await input.leadership.release(); }
    },
  };
}

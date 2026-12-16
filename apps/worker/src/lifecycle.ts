import { heartbeatWorker, listExpiredChatUploads, promoteQueuedRoutineExecutions, purgeExpiredAuditEvents, purgeExpiredMobileSignIns, reconcileRoutineNotifications, removePendingChatUpload, repairRoutineWakeups, type Db } from "@ownbot/db";
import type { ArtifactStore } from "@ownbot/adapter-kit";
import { logEvent } from "@ownbot/runner/logging/logger.ts";
import type { SandboxLifecycle } from "@ownbot/runner/sandbox/lifecycle.ts";
import type { createJobReconciler } from "@ownbot/runner/services/background-jobs.ts";
import type { createMessagingDeliveryService } from "@ownbot/runner/services/messaging-delivery.ts";
import type { createRunWorker } from "@ownbot/runner/services/run-worker.ts";

// The readiness query accepts heartbeats from the last 15 seconds.
const WORKER_HEARTBEAT_MS = 5_000;

export function readAuditRetentionDays(value: string | undefined): number | undefined {
  const raw = value?.trim();
  if (!raw) return undefined;
  if (!/^[1-9][0-9]{0,4}$/.test(raw) || Number(raw) > 36500) {
    logEvent({ event: "audit.retention_invalid" });
    throw new Error("AUDIT_RETENTION_DAYS must be a whole number from 1 to 36500");
  }
  return Number(raw);
}

export function createWorkerLifecycle(deps: {
  db: Db;
  workerId: string;
  worker: Pick<ReturnType<typeof createRunWorker>, "start" | "stop">;
  outbox: ReturnType<typeof createJobReconciler>;
  messaging: Pick<ReturnType<typeof createMessagingDeliveryService>, "reconcile" | "stop">;
  sandbox?: Pick<SandboxLifecycle, "reapIdle">;
  auditRetentionDays?: number;
  artifactStore?: ArtifactStore;
  report(): void;
}) {
  const { db, workerId, worker, outbox, messaging, sandbox, auditRetentionDays, artifactStore, report } = deps;
  let sweepTimer: ReturnType<typeof setInterval> | undefined;
  let publicationTimer: ReturnType<typeof setInterval> | undefined;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let publishing: Promise<void> | undefined;
  let sweeping: Promise<void> | undefined;
  let heartbeating: Promise<void> | undefined;
  let starting: Promise<void> | undefined;
  let stopping: Promise<void> | undefined;

  const publish = () => publishing ??= (async () => {
    await messaging.reconcile();
    await reconcileRoutineNotifications(db);
    await outbox.reconcile();
  })().finally(() => { publishing = undefined; });

  const heartbeat = () => heartbeating ??= heartbeatWorker(db, workerId, true)
    .finally(() => { heartbeating = undefined; });

  const sweep = () => sweeping ??= (async () => {
    await promoteQueuedRoutineExecutions(db);
    await repairRoutineWakeups(db);
    if (sandbox) {
      await sandbox.reapIdle(AbortSignal.timeout(60_000)).catch((error: unknown) => {
        logEvent({ event: "sandbox.reap_failed", errorName: error instanceof Error ? error.name : typeof error });
      });
    }
    await publish();
    await purgeExpiredMobileSignIns(db).catch(() => {
      logEvent({ event: "auth.mobile_sign_in_cleanup_failed" });
    });
    if (artifactStore) {
      try {
        const expired = await listExpiredChatUploads(db, new Date(Date.now() - 24 * 60 * 60 * 1000));
        for (const upload of expired) {
          await removePendingChatUpload(db, upload, (blob) => artifactStore.remove(blob)).catch(() => {
            logEvent({ event: "artifact.upload_cleanup_failed" });
          });
        }
      } catch {
        logEvent({ event: "artifact.upload_cleanup_failed" });
      }
    }
    if (auditRetentionDays !== undefined) {
      try {
        const { count, cutoff } = await purgeExpiredAuditEvents(db, auditRetentionDays);
        if (count > 0) logEvent({ event: "audit.retention_purged", count, cutoff: cutoff.toISOString() });
      } catch {
        logEvent({ event: "audit.retention_failed" });
      }
    }
  })().finally(() => { sweeping = undefined; });

  return {
    start(): Promise<void> {
      if (stopping) return stopping;
      return starting ??= (async () => {
        await worker.start();
        if (stopping) return;
        await heartbeat();
        if (stopping) return;
        heartbeatTimer = setInterval(() => { void heartbeat().catch(() => report()); }, WORKER_HEARTBEAT_MS);
        await sweep();
        if (stopping) return;
        // Graphile owns job timing. Keep outbox repair independent of messaging or sweep failures.
        sweepTimer = setInterval(() => { void sweep().catch(() => report()); }, 30_000);
        publicationTimer = setInterval(() => { void publish().catch(() => report()); }, 1000);
        outbox.start();
      })();
    },
    stop(): Promise<void> {
      return stopping ??= (async () => {
        if (sweepTimer) clearInterval(sweepTimer);
        if (publicationTimer) clearInterval(publicationTimer);
        if (heartbeatTimer) clearInterval(heartbeatTimer);
        // Let startup finish before stopping its host or releasing process-owned resources.
        await starting?.catch(() => undefined);
        await sweeping?.catch(() => report());
        await publishing?.catch(() => report());
        await heartbeating?.catch(() => report());
        await heartbeatWorker(db, workerId, false).catch(() => report());
        await outbox.stop().catch(() => report());
        messaging.stop();
        await worker.stop().catch(() => report());
      })();
    },
  };
}

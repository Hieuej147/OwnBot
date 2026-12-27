import { ROUTINE_OUTCOME_CHANNEL, compactExpiredTextDeltas, heartbeatWorker, listExpiredChatUploads, promoteQueuedRoutineExecutions, purgeExpiredAuditEvents, purgeExpiredMobileSignIns, reconcileRoutineNotifications, removePendingChatUpload, repairRoutineWakeups, type DatabaseHandle, type Db } from "@ownbot/db";
import type { ArtifactStore } from "@ownbot/adapter-kit";
import { logEvent } from "@ownbot/runner/logging/logger.ts";
import type { SandboxLifecycle } from "@ownbot/runner/sandbox/lifecycle.ts";
import type { createJobReconciler } from "@ownbot/runner/services/background-jobs.ts";
import type { createMessagingDeliveryService } from "@ownbot/runner/services/messaging-delivery.ts";
import type { createRunWorker } from "@ownbot/runner/services/run-worker.ts";

// The readiness query accepts heartbeats from the last 15 seconds.
const WORKER_HEARTBEAT_MS = 5_000;
const ROUTINE_REPAIR_MS = 30_000;
const DELTA_COMPACTION_INTERVAL_MS = 5 * 60_000;

export function readAuditRetentionDays(value: string | undefined): number | undefined {
  return readRetentionDays(value, "AUDIT_RETENTION_DAYS");
}

export function readEventDeltaRetentionDays(value: string | undefined): number | undefined {
  return readRetentionDays(value, "EVENT_DELTA_RETENTION_DAYS");
}

export function readRoutineDigestUtcHour(value: string | undefined): number | undefined {
  const raw = value?.trim();
  if (!raw) return undefined;
  if (!/^(?:[01]?[0-9]|2[0-3])$/.test(raw)) throw new Error("ROUTINE_DIGEST_UTC_HOUR must be a whole hour from 0 to 23");
  return Number(raw);
}

function readRetentionDays(value: string | undefined, name: "AUDIT_RETENTION_DAYS" | "EVENT_DELTA_RETENTION_DAYS"): number | undefined {
  const raw = value?.trim();
  if (!raw) return undefined;
  if (!/^[1-9][0-9]{0,4}$/.test(raw) || Number(raw) > 36500) {
    if (name === "AUDIT_RETENTION_DAYS") logEvent({ event: "audit.retention_invalid" });
    else logEvent({ event: "event.delta_retention_invalid" });
    throw new Error(`${name} must be a whole number from 1 to 36500`);
  }
  return Number(raw);
}

export function createWorkerLifecycle(deps: {
  db: Db;
  listen?: DatabaseHandle["listen"];
  workerId: string;
  worker: Pick<ReturnType<typeof createRunWorker>, "start" | "stop">;
  refreshDrain?(): Promise<void>;
  outbox: Pick<ReturnType<typeof createJobReconciler>, "start" | "stop">;
  messaging: Pick<ReturnType<typeof createMessagingDeliveryService>, "reconcile" | "stop">;
  sandbox?: Pick<SandboxLifecycle, "reapIdle">;
  auditRetentionDays?: number;
  eventDeltaRetentionDays?: number;
  routineDigestUtcHour?: number;
  artifactStore?: ArtifactStore;
  report(): void;
}) {
  const { db, workerId, worker, outbox, messaging, sandbox, auditRetentionDays, eventDeltaRetentionDays, artifactStore, report } = deps;
  let sweepTimer: ReturnType<typeof setInterval> | undefined;
  let publicationTimer: ReturnType<typeof setInterval> | undefined;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let routineTimer: ReturnType<typeof setInterval> | undefined;
  let outcomeSubscription: { unlisten(): Promise<void> } | undefined;
  let publishing: Promise<void> | undefined;
  let sweeping: Promise<void> | undefined;
  let heartbeating: Promise<void> | undefined;
  let reconcilingRoutines: Promise<void> | undefined;
  let routineWakeup = false;
  let nextDeltaCompaction = 0;
  let starting: Promise<void> | undefined;
  let stopping: Promise<void> | undefined;

  const publish = () => publishing ??= messaging.reconcile().finally(() => { publishing = undefined; });

  function reconcileRoutines() {
    if (stopping) return reconcilingRoutines;
    routineWakeup = true;
    return reconcilingRoutines ??= (async () => {
      try {
        do {
          routineWakeup = false;
          await reconcileRoutineNotifications(db, deps.routineDigestUtcHour);
        } while (routineWakeup && !stopping);
      } finally { reconcilingRoutines = undefined; }
    })();
  }
  function wakeRoutines() {
    void reconcileRoutines()?.catch(() => report());
  }

  const heartbeat = () => heartbeating ??= heartbeatWorker(db, workerId, true)
    .then(() => deps.refreshDrain?.())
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
    if (eventDeltaRetentionDays !== undefined && Date.now() >= nextDeltaCompaction) {
      nextDeltaCompaction = Date.now() + DELTA_COMPACTION_INTERVAL_MS;
      await compactExpiredTextDeltas(db, eventDeltaRetentionDays).catch(() => {
        logEvent({ event: "event.delta_compaction_failed" });
      });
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
        let wasListening = false;
        outcomeSubscription = await deps.listen?.(ROUTINE_OUTCOME_CHANNEL, wakeRoutines, () => {
          if (wasListening) wakeRoutines();
          wasListening = true;
        }).catch(() => { report(); return undefined; });
        if (stopping) return;
        await reconcileRoutines();
        if (stopping) return;
        routineTimer = setInterval(wakeRoutines, ROUTINE_REPAIR_MS);
        await outbox.start();
        if (stopping) return;
        await sweep();
        if (stopping) return;
        sweepTimer = setInterval(() => { void sweep().catch(() => report()); }, 30_000);
        publicationTimer = setInterval(() => { void publish().catch(() => report()); }, 1000);
      })();
    },
    stop(drain = false): Promise<void> {
      return stopping ??= (async () => {
        if (sweepTimer) clearInterval(sweepTimer);
        if (publicationTimer) clearInterval(publicationTimer);
        if (heartbeatTimer) clearInterval(heartbeatTimer);
        if (routineTimer) clearInterval(routineTimer);
        // Let startup finish before stopping its host or releasing process-owned resources.
        await starting?.catch(() => undefined);
        await outcomeSubscription?.unlisten().catch(() => report());
        await sweeping?.catch(() => report());
        await publishing?.catch(() => report());
        await heartbeating?.catch(() => report());
        await reconcilingRoutines?.catch(() => report());
        await heartbeatWorker(db, workerId, false).catch(() => report());
        await outbox.stop().catch(() => report());
        if (!drain) messaging.stop();
        await (drain ? worker.stop(true) : worker.stop()).catch(() => report());
        if (drain) messaging.stop();
      })();
    },
  };
}

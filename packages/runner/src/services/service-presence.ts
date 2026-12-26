import { type Db, type ServiceInstance, LocalArtifactReplicaError, SERVICE_INSTANCE_TTL_MS, heartbeatServiceInstance, registerServiceInstance, unregisterServiceInstance } from "@ownbot/db";
import { logEvent } from "../logging/logger.ts";

export async function startServicePresence(db: Db, instance: ServiceInstance, onLost?: () => void) {
  let refreshedAt = performance.now();
  try {
    await registerServiceInstance(db, instance);
  } catch (error) {
    logEvent({ event: "service.registration_failed", role: instance.role,
      reason: error instanceof LocalArtifactReplicaError ? error.message : "Database registration failed" });
    throw error;
  }
  let lost = false;
  let pending: Promise<void> | undefined;
  const valid = () => !lost && performance.now() - refreshedAt < SERVICE_INSTANCE_TTL_MS;
  const timer = setInterval(() => {
    if (instance.role === "api" && !valid()) {
      clearInterval(timer);
      logEvent({ event: "service.heartbeat_failed", role: instance.role });
      onLost?.();
      return;
    }
    if (pending) return;
    const started = performance.now();
    pending = heartbeatServiceInstance(db, instance).then((renewed) => {
      if (renewed) refreshedAt = started;
      else lost = true;
    }, () => logEvent({ event: "service.heartbeat_failed", role: instance.role }))
      .finally(() => { pending = undefined; });
  }, 5_000).unref();

  return {
    valid,
    async stop() {
      clearInterval(timer);
      await pending;
      await unregisterServiceInstance(db, instance.id).catch(() => {
        logEvent({ event: "service.heartbeat_failed", role: instance.role });
      });
    },
  };
}

import { pingDatabase, type Db } from "@ownbot/db";
import { logEvent } from "@ownbot/runner/logging/logger.ts";

export const HEALTH_DB_TIMEOUT_MS = 2_000;
const HEALTH_RESULT_TTL_MS = 1_000;

export interface HealthServiceDeps {
  db: Db;
  timeoutMs?: number;
}

export type HealthService = ReturnType<typeof createHealthService>;

export function createHealthService(deps: HealthServiceDeps) {
  let inFlight: Promise<boolean> | undefined;
  let cached: { up: boolean; expiresAt: number } | undefined;

  function check(): Promise<boolean> {
    if (inFlight) return inFlight;
    if (cached && performance.now() < cached.expiresAt) return Promise.resolve(cached.up);

    let timer: NodeJS.Timeout | undefined;
    let timedOut = false;
    const timeout = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        logEvent({ event: "health.db_unavailable", error: new Error("health check timed out") });
        resolve(false);
      }, deps.timeoutMs ?? HEALTH_DB_TIMEOUT_MS);
    });

    const probe = Promise.resolve().then(() => pingDatabase(deps.db)).then(() => true, (error: unknown) => {
      if (!timedOut) logEvent({ event: "health.db_unavailable", error });
      return false;
    }).then((up) => {
      clearTimeout(timer);
      cached = { up, expiresAt: performance.now() + HEALTH_RESULT_TTL_MS };
      inFlight = undefined;
      return up;
    });

    // A response timeout leaves the pool query active. Only its settlement permits a new probe.
    inFlight = Promise.race([probe, timeout]);
    return inFlight;
  }

  return { check };
}

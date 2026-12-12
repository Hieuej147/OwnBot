import { pingDatabase, type Db } from "@ownbot/db";
import { logEvent } from "@ownbot/runner/logging/logger.ts";

export const HEALTH_DB_TIMEOUT_MS = 2_000;

export interface HealthServiceDeps {
  db: Db;
  timeoutMs?: number;
}

async function databaseIsUp(db: Db, timeoutMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("health check timed out")), timeoutMs);
  });
  try {
    await Promise.race([pingDatabase(db), timeout]);
    return true;
  } catch (error) {
    // Details stay in the server log (serialized, redacted); the response never exposes them.
    logEvent({ event: "health.db_unavailable", error });
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export type HealthService = ReturnType<typeof createHealthService>;

export function createHealthService(deps: HealthServiceDeps) {
  return { check: () => databaseIsUp(deps.db, deps.timeoutMs ?? HEALTH_DB_TIMEOUT_MS) };
}

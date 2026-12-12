import { type Db, markExecutingEffectsUncertain, reconcileRoutineJobs } from "@ownbot/db";
import { settleOrphanedRuns } from "@ownbot/runner/executor/orphan-runs.ts";
import { logEvent } from "@ownbot/runner/logging/logger.ts";

/** Pre-worker recovery, retained only for the single-process characterization fixtures. */
export async function recoverAtStartup(db: Db): Promise<void> {
  const uncertain = await markExecutingEffectsUncertain(db);
  if (uncertain > 0) logEvent({ event: "effects.marked_uncertain", count: uncertain });
  await reconcileRoutineJobs(db);
  await settleOrphanedRuns(db);
}

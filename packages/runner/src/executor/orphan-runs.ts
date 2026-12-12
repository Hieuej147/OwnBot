import { type Db, settleRunningRuns } from "@ownbot/db";
import { loggedFrame } from "../agui/event-log.ts";
import { createAgUiMapper } from "../agui/mapper.ts";
import { logEvent } from "../logging/logger.ts";

/**
 * At startup, before serving: every run still running was cut off when the previous process
 * stopped. Each fails with exactly one RUN_ERROR {code: "interrupted"} (fixed message), logged in
 * its thread's transaction. Logs runs.settled_orphans (metadata only) when any was settled.
 * Returns how many runs were settled.
 */
export async function settleOrphanedRuns(db: Db): Promise<number> {
  const count = await settleRunningRuns(db, {
    finishedAt: new Date(),
    // A fresh mapper has no open message: it maps the failure to the RUN_ERROR frame alone.
    events: ({ threadId, runId }) =>
      createAgUiMapper()
        .map({ type: "run.failed", payload: { threadId, runId, message: "interrupted", code: "interrupted" } })
        .map((frame) => loggedFrame(runId, frame)),
  });
  if (count > 0) logEvent({ event: "runs.settled_orphans", count });
  return count;
}

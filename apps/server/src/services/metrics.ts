import { histogram, LATENCY_SECONDS_BUCKETS, metric } from "@ownbot/contracts";
import { type Db, readRunQueueMetrics } from "@ownbot/db";

import { renderSseMetrics } from "@ownbot/runner/logging/sse-metrics.ts";

export const submitToAdmit = histogram("ownbot_run_submit_to_admit_seconds", LATENCY_SECONDS_BUCKETS);

export async function collectApiMetrics(db: Db): Promise<string> {
  const { depth, age } = await readRunQueueMetrics(db);
  return submitToAdmit.render() + metric("ownbot_run_queue_depth", "gauge", depth) +
    metric("ownbot_run_queue_oldest_seconds", "gauge", age) +
    renderSseMetrics();
}

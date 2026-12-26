import type Docker from "dockerode";
import { metric } from "../../../packages/contracts/src/prometheus.ts";
import { LABEL } from "./spec.ts";

export function createComputerMetrics(docker: Docker, deployment: string) {
  let pending: Promise<string> | undefined;

  async function collect(): Promise<string> {
    const running = await docker.listContainers({ filters: {
      status: ["running"],
      label: [`${LABEL.managed}=true`, `${LABEL.deployment}=${deployment}`, `${LABEL.kind}=computer`],
    } });
    let rss = 0;
    let sampled = 0;
    for (let offset = 0; offset < running.length; offset += 8) {
      await Promise.all(running.slice(offset, offset + 8).map(async ({ Id }) => {
        // A computer may stop between list and stats. Coverage is exported with the aggregate.
        const snapshot = await docker.getContainer(Id).stats({ stream: false, "one-shot": true })
          .catch((error: unknown) => {
            if (typeof error === "object" && error && "statusCode" in error && error.statusCode === 404) return undefined;
            throw error;
          });
        const stats: Partial<Record<string, number>> | undefined = snapshot?.memory_stats.stats;
        const bytes = stats?.total_rss ?? stats?.rss ?? stats?.anon;
        if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return;
        rss += bytes;
        sampled += 1;
      }));
    }
    return metric("ownbot_computers_active", "gauge", running.length) +
      metric("ownbot_computers_rss_samples", "gauge", sampled) +
      metric("ownbot_computers_rss_bytes", "gauge", rss);
  }

  return () => pending ??= collect().finally(() => { pending = undefined; });
}

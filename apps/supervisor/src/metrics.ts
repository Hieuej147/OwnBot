import type Docker from "dockerode";
import { metric } from "../../../packages/contracts/src/prometheus.ts";
import { LABEL } from "./spec.ts";

function nonnegative(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value) && value >= 0;
}

export function createComputerMetrics(docker: Docker, deployment: string) {
  let pending: Promise<string> | undefined;

  async function collect(): Promise<string> {
    const running = await docker.listContainers({ filters: {
      status: ["running"],
      label: [`${LABEL.managed}=true`, `${LABEL.deployment}=${deployment}`, `${LABEL.kind}=computer`],
    } });
    let rss = 0;
    let sampled = 0;
    let cpuSamples = 0;
    let cpuPeriods = 0;
    let throttledPeriods = 0;
    let memorySamples = 0;
    let peakMemory = 0;
    let pidSamples = 0;
    let peakPids = 0;
    for (let offset = 0; offset < running.length; offset += 8) {
      await Promise.all(running.slice(offset, offset + 8).map(async ({ Id }) => {
        // A computer may stop between list and stats. Coverage is exported with the aggregate.
        const snapshot = await docker.getContainer(Id).stats({ stream: false, "one-shot": true })
          .catch((error: unknown) => {
            if (typeof error === "object" && error && "statusCode" in error && error.statusCode === 404) return undefined;
            throw error;
          });
        const stats: Partial<Record<string, number>> | undefined = snapshot?.memory_stats?.stats;
        const bytes = stats?.total_rss ?? stats?.rss ?? stats?.anon;
        if (nonnegative(bytes)) {
          rss += bytes;
          sampled += 1;
        }
        const cpu = snapshot?.cpu_stats?.throttling_data;
        if (cpu && nonnegative(cpu.periods) && nonnegative(cpu.throttled_periods)) {
          cpuSamples += 1;
          cpuPeriods += cpu.periods;
          throttledPeriods += cpu.throttled_periods;
        }
        const memory = snapshot?.memory_stats;
        if (memory && nonnegative(memory.usage) && nonnegative(memory.limit) && memory.limit > 0) {
          memorySamples += 1;
          peakMemory = Math.max(peakMemory, memory.usage / memory.limit);
        }
        const pids = snapshot?.pids_stats;
        if (pids && nonnegative(pids.current) && nonnegative(pids.limit) && pids.limit > 0) {
          pidSamples += 1;
          peakPids = Math.max(peakPids, pids.current / pids.limit);
        }
      }));
    }
    return metric("ownbot_computers_active", "gauge", running.length) +
      metric("ownbot_computers_rss_samples", "gauge", sampled) +
      metric("ownbot_computers_rss_bytes", "gauge", rss) +
      // These are gauges: CPU periods belong to the currently running containers.
      metric("ownbot_computers_cpu_throttling_samples", "gauge", cpuSamples) +
      metric("ownbot_computers_cpu_periods", "gauge", cpuPeriods) +
      metric("ownbot_computers_cpu_throttled_periods", "gauge", throttledPeriods) +
      metric("ownbot_computers_memory_limit_samples", "gauge", memorySamples) +
      (memorySamples ? metric("ownbot_computers_memory_limit_peak_ratio", "gauge", peakMemory) : "") +
      metric("ownbot_computers_pid_limit_samples", "gauge", pidSamples) +
      (pidSamples ? metric("ownbot_computers_pid_limit_peak_ratio", "gauge", peakPids) : "");
  }

  return () => pending ??= collect().finally(() => { pending = undefined; });
}

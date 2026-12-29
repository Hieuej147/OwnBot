import type Docker from "dockerode";
import { expect, test, vi } from "vitest";
import { createComputerMetrics } from "./metrics.ts";

test("collects memory, CPU and PID pressure signals with independent sample coverage", async () => {
  const snapshots = {
    first: { memory_stats: { usage: 64, limit: 128, stats: { rss: 32 } },
      cpu_stats: { throttling_data: { periods: 20, throttled_periods: 4 } }, pids_stats: { current: 6, limit: 8 } },
    second: { memory_stats: { usage: 32, limit: 128, stats: {} }, pids_stats: { current: 2 } },
  };
  const docker = {
    listContainers: vi.fn(async () => [{ Id: "first" }, { Id: "second" }, { Id: "removed" }]),
    getContainer: (id: keyof typeof snapshots | "removed") => ({
      stats: async () => {
        if (id === "removed") throw { statusCode: 404 };
        return snapshots[id];
      },
    }),
  };
  const collect = createComputerMetrics(docker as unknown as Docker, "fixture");
  const [report] = await Promise.all([collect(), collect()]);

  expect(docker.listContainers).toHaveBeenCalledTimes(1);
  for (const sample of ["active 3", "rss_samples 1", "rss_bytes 32", "cpu_throttling_samples 1", "cpu_periods 20",
    "cpu_throttled_periods 4", "memory_limit_samples 2", "memory_limit_peak_ratio 0.5", "pid_limit_samples 1", "pid_limit_peak_ratio 0.75"]) {
    expect(report).toContain(`ownbot_computers_${sample}\n`);
  }
});

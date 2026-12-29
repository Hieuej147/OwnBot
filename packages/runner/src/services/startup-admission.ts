import { readFileSync } from "node:fs";
import { RUN_STARTUP_MEMORY_RESERVE_BYTES } from "@ownbot/contracts";
import type { RunStartupAdmission } from "@ownbot/db";
import { sampleWorkerMemory } from "./interactive-admission.ts";

function bootId(): string | undefined {
  try {
    const id = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    if (/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) return id;
  } catch { /* Keep per-worker accounting when the host is not identifiable. */ }
}

function hostMemoryAvailable(): number | undefined {
  try {
    const match = /^MemAvailable:\s+(\d+) kB$/m.exec(readFileSync("/proc/meminfo", "utf8"));
    if (match) return Number(match[1]) * 1024;
  } catch { /* Local memory checks still apply. */ }
}

export function createStartupAdmission(owner: string, workerMemory = sampleWorkerMemory): RunStartupAdmission & {
  observeWorkerMemory: (memory: ReturnType<typeof sampleWorkerMemory>) => void;
} {
  const host = process.platform === "linux" ? bootId() : undefined;
  const reserve = RUN_STARTUP_MEMORY_RESERVE_BYTES;
  const recoveryMargin = reserve / 4;
  let lowWorkerMemory = false;
  function observeWorkerMemory(memory: ReturnType<typeof sampleWorkerMemory>) {
    const available = Math.min(memory.memoryAvailableBytes, memory.heapAvailableBytes);
    // Require more headroom after a low sample. Pending reservations do not change this state.
    lowWorkerMemory = available <= reserve + (lowWorkerMemory ? recoveryMargin : 0);
  }
  return {
    hostId: host ?? owner,
    observeWorkerMemory,
    sample() {
      const memory = workerMemory();
      observeWorkerMemory(memory);
      const { memoryAvailableBytes, heapAvailableBytes } = memory;
      const hostAvailableBytes = host ? hostMemoryAvailable() : undefined;
      return {
        workerAvailableBytes: memoryAvailableBytes, heapAvailableBytes,
        ...(hostAvailableBytes === undefined ? {} : { hostAvailableBytes }),
        ...(lowWorkerMemory ? { workerRecoveryMarginBytes: recoveryMargin } : {}),
      };
    },
  };
}

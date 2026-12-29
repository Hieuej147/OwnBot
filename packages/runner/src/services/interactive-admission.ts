import { readFileSync } from "node:fs";
import { getHeapStatistics } from "node:v8";
import { RUN_STARTUP_MEMORY_RESERVE_BYTES as reserveBytes, metric } from "@ownbot/contracts";
import { logEvent } from "../logging/logger.ts";

function reclaimableFileCache(): number {
  if (!process.constrainedMemory()) return 0;
  try {
    const group = /^0::(\/.*)$/m.exec(readFileSync("/proc/self/cgroup", "utf8"))?.[1];
    if (!group) return 0;
    const stat = readFileSync(`/sys/fs/cgroup${group === "/" ? "" : group}/memory.stat`, "utf8");
    return Number(/^inactive_file (\d+)$/m.exec(stat)?.[1] ?? 0);
  } catch {
    return 0;
  }
}

export function sampleWorkerMemory() {
  const heap = getHeapStatistics();
  const available = process.availableMemory();
  return {
    heapAvailableBytes: heap.heap_size_limit - heap.used_heap_size,
    memoryAvailableBytes: available > reserveBytes ? available : available + reclaimableFileCache(),
  };
}

function hostPressureMetrics(): string {
  if (process.platform !== "linux") return "";
  return ["cpu", "memory", "io"].map((resource) => {
    try {
      const pressure = /^some avg10=(\d+(?:\.\d+)?)(?=\s)/m.exec(readFileSync(`/proc/pressure/${resource}`, "utf8"));
      if (pressure) return metric(`ownbot_host_${resource}_pressure_some_avg10_ratio`, "gauge", Number(pressure[1]) / 100);
    } catch { /* PSI may be disabled or hidden. */ }
    return "";
  }).join("");
}

export function createInteractiveAdmission(limit: number, sample = sampleWorkerMemory,
  observe?: (memory: ReturnType<typeof sampleWorkerMemory>) => void) {
  type MemoryDecision = "ready" | "memory_pressure" | "heap_pressure" | "heap_and_memory_pressure";
  type Decision = MemoryDecision | "draining" | "interactive_limit";
  let previous: Decision = "ready";
  let previousShadow: MemoryDecision = "ready";
  let blockedAt: number | undefined;

  function evaluate(active: number, stopping: boolean) {
    const memory = sample();
    const heapPressure = memory.heapAvailableBytes <= reserveBytes;
    const physicalPressure = memory.memoryAvailableBytes <= reserveBytes;
    const shadow: MemoryDecision = heapPressure
      ? (physicalPressure ? "heap_and_memory_pressure" : "heap_pressure")
      : (physicalPressure ? "memory_pressure" : "ready");
    const decision: Decision = stopping ? "draining" : active >= limit ? "interactive_limit" : shadow;
    return { ...memory, decision, shadow };
  }

  return {
    hasCapacity(active: number, stopping: boolean): boolean {
      if (stopping) return false;
      const state = evaluate(active, stopping);
      observe?.(state);
      if (state.decision !== previous || state.shadow !== previousShadow) {
        const now = performance.now();
        const waitedMs = blockedAt === undefined ? undefined : Math.round(now - blockedAt);
        logEvent({ event: "worker.admission_changed", active, limit, reserveBytes, ...state, waitedMs });
        blockedAt = state.decision === "ready" ? undefined : blockedAt ?? now;
        previous = state.decision;
        previousShadow = state.shadow;
      }
      return state.decision === "ready";
    },
    renderMetrics(active: number, stopping: boolean): string {
      const state = evaluate(active, stopping);
      return metric("ownbot_worker_interactive_active", "gauge", active) +
        metric("ownbot_worker_interactive_limit", "gauge", limit) +
        metric("ownbot_worker_interactive_capacity_available", "gauge", Number(state.decision === "ready")) +
        metric("ownbot_worker_interactive_shadow_memory_allows", "gauge", Number(state.shadow === "ready")) +
        metric("ownbot_worker_admission_reserve_bytes", "gauge", reserveBytes) +
        metric("ownbot_worker_admission_memory_available_bytes", "gauge", state.memoryAvailableBytes) +
        metric("ownbot_worker_admission_heap_available_bytes", "gauge", state.heapAvailableBytes) + hostPressureMetrics();
    },
  };
}

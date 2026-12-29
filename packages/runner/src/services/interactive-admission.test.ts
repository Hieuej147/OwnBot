import { DEFAULT_MEMBER_FILE_MAX_BYTES } from "@ownbot/contracts";
import { expect, onTestFinished, test } from "vitest";
import { captureLogs } from "../logging/memory-sink.ts";
import { createInteractiveAdmission } from "./interactive-admission.ts";

test("the shadow decision detects spare memory while the configured limit still defers work", () => {
  const logs = captureLogs();
  onTestFinished(logs.restore);
  const reserve = DEFAULT_MEMBER_FILE_MAX_BYTES * 4;
  const memory = { heapAvailableBytes: reserve + 1, memoryAvailableBytes: reserve + 1 };
  const admission = createInteractiveAdmission(2, () => memory);

  expect(admission.hasCapacity(2, false)).toBe(false);
  expect(admission.hasCapacity(2, false)).toBe(false);
  expect(admission.renderMetrics(2, false)).toContain("ownbot_worker_interactive_shadow_memory_allows 1\n");

  memory.heapAvailableBytes = reserve;
  expect(admission.hasCapacity(2, false)).toBe(false);
  expect(admission.renderMetrics(2, false)).toContain("ownbot_worker_interactive_shadow_memory_allows 0\n");
  expect(admission.hasCapacity(1, false)).toBe(false);

  memory.heapAvailableBytes += 1;
  expect(admission.hasCapacity(1, false)).toBe(true);
  expect(admission.hasCapacity(1, true)).toBe(false);
  expect(logs.events).toMatchObject([
    { decision: "interactive_limit", shadow: "ready" },
    { decision: "interactive_limit", shadow: "heap_pressure" },
    { decision: "heap_pressure", shadow: "heap_pressure" },
    { decision: "ready", shadow: "ready", waitedMs: expect.any(Number) },
  ]);
});

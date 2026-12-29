import { RUN_STARTUP_MEMORY_RESERVE_BYTES as reserve } from "@ownbot/contracts";
import { expect, test } from "vitest";
import { createStartupAdmission } from "./startup-admission.ts";

test("worker memory must recover past the margin after a low admission sample", () => {
  const memory = { memoryAvailableBytes: reserve, heapAvailableBytes: reserve * 2 };
  const admission = createStartupAdmission(crypto.randomUUID(), () => memory);
  admission.observeWorkerMemory(memory);
  memory.memoryAvailableBytes = reserve + 1;
  expect(admission.sample().workerRecoveryMarginBytes).toBe(reserve / 4);
  memory.memoryAvailableBytes = reserve * 1.25 + 1;
  expect(admission.sample().workerRecoveryMarginBytes).toBeUndefined();
});

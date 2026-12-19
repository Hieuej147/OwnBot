import { expect, test } from "vitest";
import { computerResourceIdle, computerResourceWaitMs } from "./computer-resource-policy.ts";

test("desktop waits by turn lane within the tool deadline", () => {
  expect(computerResourceWaitMs("desktop", "interactive", 100_000)).toBe(5_000);
  expect(computerResourceWaitMs("desktop", "background", 100_000)).toBe(60_000);
  expect(computerResourceWaitMs("desktop", "background", 45_000)).toBe(45_000);
  expect(computerResourceWaitMs("desktop", "interactive", -1)).toBe(0);
});

test("desktop becomes idle two minutes after last use", () => {
  const lastUsedAt = new Date(1000);
  expect(computerResourceIdle("desktop", lastUsedAt, new Date(120_999))).toBe(false);
  expect(computerResourceIdle("desktop", lastUsedAt, new Date(121_000))).toBe(true);
});

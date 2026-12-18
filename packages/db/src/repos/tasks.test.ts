import { expect, test } from "vitest";
import { taskDisplayStatus } from "./task-status.ts";

test.each([
  ["saved", true, true, "failed", "saved"],
  ["done", true, true, "failed", "resolved"],
  ["open", true, true, "failed", "needs_input"],
  ["open", false, true, "failed", "working"],
  ["open", false, false, "failed", "failed"],
  ["open", false, false, "completed", "ready_for_review"],
  ["open", false, false, "cancelled", "ready_for_review"],
  ["open", false, false, null, "ready_for_review"],
] as const)("derives status for %s / waiting %s / working %s / last run %s", (state, waiting, working, latest, expected) => {
  expect(taskDisplayStatus(state, waiting, working, latest)).toBe(expected);
});

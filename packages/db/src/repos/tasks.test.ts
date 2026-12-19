import { expect, test } from "vitest";
import { plainTaskPreview, taskDisplayStatus } from "./task-status.ts";

test("keeps underscores in task preview identifiers and removes Markdown emphasis", () => {
  expect(plainTaskPreview("Use `schedule_create` and channel__result.")).toBe("Use schedule_create and channel__result.");
  expect(plainTaskPreview("Use _one word_, __another__, and _schedule_update_.")).toBe("Use one word, another, and schedule_update.");
});

test.each([
  ["saved", true, true, "failed", "saved"],
  ["done", true, true, "failed", "resolved"],
  ["open", true, true, "failed", "needs_input"],
  ["open", false, true, "failed", "working"],
  ["open", false, false, "failed", "failed"],
  ["open", false, false, "completed", "ready_for_review"],
  ["open", false, false, "cancelled", "stopped"],
  ["open", false, false, null, "ready_for_review"],
] as const)("derives status for %s / waiting %s / working %s / last run %s", (state, waiting, working, latest, expected) => {
  expect(taskDisplayStatus(state, waiting, working, latest)).toBe(expected);
});

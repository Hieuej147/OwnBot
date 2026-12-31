import { expect, test } from "vitest";
import { INTERRUPTED_RUN_ERROR_MESSAGE, REMOTE_MODEL_ERROR_MESSAGES } from "@ownbot/contracts";
import { plainTaskPreview, taskDisplayStatus, taskFailureReason } from "./task-status.ts";

test("an interrupted task says the host restarted or stopped responding, not only that a server stopped", () => {
  expect(taskFailureReason("interrupted", INTERRUPTED_RUN_ERROR_MESSAGE)).toBe("The host restarted or stopped responding during the run.");
});

test("remote task failures use the fixed external model messages", () => {
  for (const message of Object.values(REMOTE_MODEL_ERROR_MESSAGES)) expect(taskFailureReason("remote", message)).toBe(message);
  expect(taskFailureReason("remote", "untrusted details")).toBe("The bot’s external agent could not finish.");
});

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

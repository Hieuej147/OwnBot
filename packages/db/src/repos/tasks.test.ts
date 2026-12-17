import { expect, test } from "vitest";
import { taskDisplayStatus } from "./tasks.ts";

test("derives the status of open tasks with input taking precedence over work", () => {
  expect(taskDisplayStatus("open", true, true)).toBe("needs_input");
  expect(taskDisplayStatus("open", true, false)).toBe("needs_input");
  expect(taskDisplayStatus("open", false, true)).toBe("working");
  expect(taskDisplayStatus("open", false, false)).toBe("idle");
});

test.each(["review", "done", "cancelled"] as const)("keeps the person's task state %s", (state) => {
  expect(taskDisplayStatus(state, true, true)).toBe(state);
});

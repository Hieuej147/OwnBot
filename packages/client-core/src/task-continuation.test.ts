import { expect, test } from "vitest";
import { taskContinuation } from "./tasks.ts";

test("displays the scheduled continuation and prefers the continuation note", () => {
  const task = { activeRunId: null, archivedAt: null, continueAt: "2026-12-19T09:00:00.000Z",
    continueNote: "Resume after the report arrives.", next: "Check the report." };
  expect(taskContinuation(task)).toMatchObject({ waiting: expect.stringMatching(/^Waiting until /), note: task.continueNote });
  expect(taskContinuation({ ...task, continueNote: null }).note).toBe(task.next);
  expect(taskContinuation({ ...task, activeRunId: "running" })).toEqual({ waiting: undefined, note: task.next });
  expect(taskContinuation({ ...task, archivedAt: "2026-12-19T08:00:00.000Z" }).waiting).toBeUndefined();
});

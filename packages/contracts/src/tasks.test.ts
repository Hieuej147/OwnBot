import { expect, test } from "vitest";
import { z } from "zod";
import { TaskContinueInputSchema, TaskDisplayStatusSchema, TaskListSchema, TaskSchema } from "./tasks.ts";

test("task continuation accepts only bounded delays and notes", () => {
  const valid = { afterMinutes: 15, next: "Check the draft again." };
  expect(TaskContinueInputSchema.parse(valid)).toEqual(valid);
  expect(TaskContinueInputSchema.safeParse({ ...valid, afterMinutes: 10_080, next: "x".repeat(2_000), progress: "Draft saved." }).success).toBe(true);
  for (const afterMinutes of [14, 10_081, 15.5, "15"]) {
    expect(TaskContinueInputSchema.safeParse({ ...valid, afterMinutes }).success).toBe(false);
  }
  for (const next of ["", "   ", "\0", "x".repeat(2_001)]) {
    expect(TaskContinueInputSchema.safeParse({ ...valid, next }).success).toBe(false);
  }
  for (const progress of ["", 1, "x".repeat(20_001)]) {
    expect(TaskContinueInputSchema.safeParse({ ...valid, progress }).success).toBe(false);
  }
  expect(TaskContinueInputSchema.safeParse({ ...valid, runId: crypto.randomUUID() }).success).toBe(false);
});

test("an old client can read a scheduled task and new clients can read old responses", () => {
  const previousStatus = z.enum(["saved", "resolved", "needs_input", "working", "failed", "stopped", "ready_for_review"]);
  expect(TaskDisplayStatusSchema.options).toEqual(previousStatus.options);
  const previousTask = TaskSchema.omit({ continueAt: true, continueNote: true, fileSummary: true }).extend({ status: previousStatus });
  const old = {
    id: crypto.randomUUID(), botId: crypto.randomUUID(), threadId: crypto.randomUUID(),
    title: "Check the draft", brief: "Check the draft", state: "open", source: "person",
    status: "working", next: "Check the draft again.", activeRunId: null, latestRunId: null,
    scheduleId: null, routineName: null, suggestedByBotId: null, summary: null, seenAt: null, archivedAt: null,
    createdAt: "2026-12-17T00:00:00.000Z", updatedAt: "2026-12-17T00:00:00.000Z", lastActivityAt: "2026-12-17T00:00:00.000Z",
  };
  const file = { artifactId: crypto.randomUUID(), name: "report.pdf", mediaType: "application/pdf", sizeBytes: 128 };
  const fileSummary = { files: [file], total: 1 };
  const waiting = TaskSchema.parse({ ...old, fileSummary, continueAt: "2026-12-17T01:00:00.000Z", continueNote: "Check the draft again." });
  expect(previousTask.parse(waiting)).toEqual(old);
  expect(TaskListSchema.parse({ tasks: [old, waiting] }).tasks).toEqual([old, waiting]);
  expect(TaskListSchema.safeParse({ tasks: [{ ...old, fileSummary: { files: Array(4).fill(file), total: 4 } }] }).success).toBe(false);
});

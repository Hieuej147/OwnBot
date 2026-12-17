import { expect, test } from "vitest";
import { groupTasks, taskHasNewActivity } from "@ownbot/client-core";
import type { Task } from "@ownbot/contracts";

const now = "2026-12-17T00:00:00.000Z";
const fixture: Task = {
  id: "00000000-0000-4000-8000-000000000001", botId: "00000000-0000-4000-8000-000000000002",
  threadId: "00000000-0000-4000-8000-000000000003", title: "Draft", brief: "Prepare a draft.",
  state: "open", source: "person", status: "idle", scheduleId: null, summary: null, activeRunId: null,
  seenAt: null, lastActivityAt: now, createdAt: now, updatedAt: now, archivedAt: null,
};

test("lists active groups in priority order and includes empty groups for their counts", () => {
  const groups = groupTasks([fixture, { ...fixture, status: "working" }, { ...fixture, status: "needs_input" }]);
  expect(groups.slice(0, 4).map(({ label, tasks }) => [label, tasks.length])).toEqual([
    ["Needs input", 1], ["Working", 1], ["Ready for review", 0], ["Idle", 1],
  ]);
});

test("shows new activity when a task has never been seen or has newer activity", () => {
  expect(taskHasNewActivity(fixture)).toBe(true);
  expect(taskHasNewActivity({ ...fixture, seenAt: now })).toBe(false);
  expect(taskHasNewActivity({ ...fixture, seenAt: "2026-12-16T00:00:00.000Z" })).toBe(true);
});

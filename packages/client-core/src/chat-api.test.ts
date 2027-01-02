import { expect, test, vi } from "vitest";
import type { TaskReport } from "@ownbot/contracts";
import { loadHistoryTaskReports } from "./chat-api.ts";

function report(seq: number): TaskReport {
  return { seq, taskId: crypto.randomUUID(), runId: crypto.randomUUID(), title: "Task", preview: "Done",
    status: "ready_for_review", createdAt: new Date(0).toISOString(), afterMessageId: null };
}

test("loads older task reports in the requested context without repeating the history request", async () => {
  const threadId = crypto.randomUUID();
  const loadPage = vi.fn()
    .mockResolvedValueOnce({ taskReports: [report(4), report(5)], nextCursor: 4 })
    .mockResolvedValueOnce({ taskReports: [report(3)], nextCursor: null });
  const history = await loadHistoryTaskReports({ messages: [], headId: null, taskReports: [report(6)], taskReportsNextCursor: 6 },
    threadId, "earlier", loadPage);
  expect(history.taskReports?.map(({ seq }) => seq)).toEqual([3, 4, 5, 6]);
  expect(loadPage.mock.calls).toEqual([6, 4].map((cursor) => [`/api/threads/${threadId}/task-reports?scope=earlier&cursor=${cursor}`]));
  expect(history.taskReportsNextCursor).toBeUndefined();
});

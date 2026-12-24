import { createElement } from "react";
import { afterEach, expect, test, vi } from "vitest";
import type { Attachment, Task } from "@ownbot/contracts";
import { button, mount, type Mounted } from "../../components/bots/connectors/test-dom";

const history = vi.hoisted(() => ({ messages: [] as Array<{ attachments?: Attachment[] }> }));
vi.mock("@assistant-ui/react", () => ({ useAuiState: () => [] }));
vi.mock("../../lib/threads/queries", () => ({ useChatHistory: () => ({ data: { messages: history.messages } }) }));
const { TaskDetails } = await import("./task-details");

const now = "2026-12-17T00:00:00.000Z";
const task: Task = {
  id: "00000000-0000-4000-8000-000000000001", botId: "00000000-0000-4000-8000-000000000002",
  threadId: "00000000-0000-4000-8000-000000000003", title: "Budget", brief: "Prepare the budget.",
  state: "open", source: "person", status: "ready_for_review", next: "The budget is ready.",
  scheduleId: null, routineName: null, suggestedByBotId: null, summary: null, activeRunId: null, latestRunId: null,
  seenAt: null, lastActivityAt: now, createdAt: now, updatedAt: now, archivedAt: null,
};
const file = (id: number, name: string, mediaType: Attachment["mediaType"], sizeBytes = 2048): Attachment =>
  ({ artifactId: `00000000-0000-4000-8000-00000000010${id}`, name, mediaType, sizeBytes });

let view: Mounted | undefined;
afterEach(() => {
  view?.unmount();
  view = undefined;
});

test("task files are chips that open a preview, without repeating a file the chat also sent", async () => {
  const sheet = file(1, "budget.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  history.messages = [{ attachments: [sheet, file(2, "notes.md", "text/markdown")] }];
  view = await mount(createElement(TaskDetails, { task, updates: [], resources: [sheet] }));
  const files = view.container.querySelector('[aria-label="Files"]');
  expect([...files!.querySelectorAll("li")].map((item) => item.textContent)).toEqual(["budget.xlsx2 KiB", "notes.md2 KiB"]);
  expect(button(view.container, "Preview budget.xlsx")).toBeTruthy();
  expect(button(view.container, "Preview notes.md")).toBeTruthy();
});

test("a task without files says so", async () => {
  history.messages = [];
  view = await mount(createElement(TaskDetails, { task, updates: [], resources: [] }));
  expect(view.container.textContent).toContain("No files yet.");
});

import { createElement, useState } from "react";
import { afterEach, expect, test, vi } from "vitest";
import type { Attachment, TaskDetail } from "@ownbot/contracts";
import { button, click, mount, type Mounted } from "../../components/bots/connectors/test-dom";

vi.mock("@assistant-ui/react", () => ({ useAuiState: () => [] }));
vi.mock("../../lib/threads/queries", () => ({ useChatHistory: () => ({ data: { messages: [] } }) }));
vi.mock("../../components/files/file-preview", () => ({
  FilePreview: () => null,
  FilePreviewContent: ({ file }: { file: { name: string } }) => createElement("p", { "data-testid": "file-view" }, `Viewing ${file.name}`),
}));
const { default: FileChips } = await import("../../components/chat/file-chips");
const { OpenFileTabContext } = await import("../../components/chat/file-tabs-context");
const { TaskSidePanel, useTaskSidePanel } = await import("./task-side-panel");

const now = "2026-12-17T00:00:00.000Z";
const file = (id: number, name: string): Attachment => ({ artifactId: `00000000-0000-4000-8000-00000000010${id}`, name, mediaType: "text/markdown", sizeBytes: 64 });
const detail: TaskDetail = {
  task: {
    id: "00000000-0000-4000-8000-000000000001", botId: "00000000-0000-4000-8000-000000000002",
    threadId: "00000000-0000-4000-8000-000000000003", title: "Cities", brief: "Summarize the cities.",
    state: "open", source: "person", status: "ready_for_review", next: "Ready.", scheduleId: null, routineName: null,
    suggestedByBotId: null, summary: null, activeRunId: null, latestRunId: null, seenAt: null, lastActivityAt: now,
    createdAt: now, updatedAt: now, archivedAt: null,
  },
  updates: [],
  resources: [file(1, "cities.md")],
};

function Harness() {
  const [open, setOpen] = useState(false);
  const panel = useTaskSidePanel(setOpen);
  return createElement(OpenFileTabContext.Provider, { value: panel.openFile },
    createElement(FileChips, { attachments: [file(2, "notes.md")] }),
    open && createElement(TaskSidePanel, { detail, panel, wide: true, onClose: () => setOpen(false) }));
}

let view: Mounted | undefined;
afterEach(() => {
  view?.unmount();
  view = undefined;
});

const tabs = (container: HTMLElement) => [...container.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent);

test("files from the chat and from Task details open as panel tabs, and closing one returns to the details", async () => {
  view = await mount(createElement(Harness));
  const { container } = view;
  await click(button(container, "Preview notes.md"));
  expect(tabs(container)).toEqual(["Task details", "notes.md"]);
  expect(container.querySelector('[data-testid="file-view"]')?.textContent).toBe("Viewing notes.md");
  await click(button(container, "Task details"));
  await click(button(container, "Preview cities.md"));
  expect(tabs(container)).toEqual(["Task details", "notes.md", "cities.md"]);
  await click(button(container, "Preview notes.md"));
  expect(tabs(container)).toEqual(["Task details", "notes.md", "cities.md"]);
  expect(container.querySelector('[data-testid="file-view"]')?.textContent).toBe("Viewing notes.md");
  await click(button(container, "Close notes.md"));
  await click(button(container, "Close cities.md"));
  expect(tabs(container)).toEqual(["Task details"]);
  expect(container.textContent).toContain("Summarize the cities.");
  await click(button(container, "Close panel"));
  expect(container.querySelector('[role="tablist"]')).toBeNull();
});

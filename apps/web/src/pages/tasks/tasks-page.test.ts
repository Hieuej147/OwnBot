import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import { createElement } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { filterTasks, groupTasks, taskHasNewActivity, taskWaitingLabel } from "@ownbot/client-core";
import type { Task } from "@ownbot/contracts";
import { button, click, mount, settled } from "../../components/bots/connectors/test-dom";

const mocks = vi.hoisted(() => ({ mutateAsync: vi.fn(), mutate: vi.fn(), useTask: vi.fn(), upNext: [] as unknown[], bots: [] as unknown[],
  toast: vi.fn(), closeToast: vi.fn() }));
vi.mock("../../app/use-app-frame", () => ({ useAppFrame: () => ({ bots: mocks.bots }) }));
vi.mock("../../hooks/use-media-query", () => ({ useMediaQuery: () => true }));
vi.mock("../../components/ui/toast", () => ({
  useToastManager: () => ({ add: mocks.toast, close: mocks.closeToast }),
}));
vi.mock("../../components/bots/bot-avatar", () => ({ Avatar: () => null }));
vi.mock("../../components/chat/chat-workspace", () => ({ default: ({ children }: { children: React.ReactNode }) => children }));
vi.mock("../../components/files/file-preview", () => ({
  FilePreviewContent: ({ file }: { file: { name: string } }) => createElement("p", null, `Viewing ${file.name}`),
}));
vi.mock("./task-details", () => ({ TaskDetails: () => null }));
vi.mock("./task-page", () => ({ TaskPage: () => null }));
vi.mock("../../lib/tasks/queries", () => ({
  useTasks: (scope: string) => ({ data: { tasks: scope === "active" ? [fixture] : scope === "up_next" ? mocks.upNext : [] } }),
  useCreateTask: () => ({}),
  useTask: mocks.useTask,
  useTaskAction: () => ({ mutateAsync: mocks.mutateAsync, mutate: mocks.mutate }),
}));

const { TaskComposer } = await import("./task-composer");
const { TaskFailedNotice } = await import("./task-failed-notice");
const { TaskRow } = await import("./task-row");
const { ChatTaskCard, ChatTaskReports } = await import("../../components/tasks/chat-task-card");
const { default: TasksPage } = await import("./tasks-page");
const { ApiError } = await import("../../api/client");
const { MemoryRouter, Route, Routes, useLocation } = await import("react-router-dom");
// Popup positioning can finish after a test has restored its stubs.
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.requestAnimationFrame ??= ((callback: FrameRequestCallback) => setTimeout(() => callback(0), 0)) as unknown as typeof requestAnimationFrame;
globalThis.cancelAnimationFrame ??= (handle) => clearTimeout(handle);
const now = "2026-12-17T00:00:00.000Z";
const fixture: Task = {
  id: "00000000-0000-4000-8000-000000000001", botId: "00000000-0000-4000-8000-000000000002",
  threadId: "00000000-0000-4000-8000-000000000003", title: "Draft", brief: "Prepare a draft.",
  state: "open", source: "person", status: "ready_for_review", next: "The draft is ready.",
  scheduleId: null, routineName: null, suggestedByBotId: null, summary: null, activeRunId: null, latestRunId: null,
  seenAt: null, lastActivityAt: now, createdAt: now, updatedAt: now, archivedAt: null,
};

afterEach(() => vi.resetAllMocks());

test("the waiting label uses the local time and adds the day for a later wake", () => {
  const localMorning = new Date(2026, 11, 17, 9);
  const waiting = { ...fixture, status: "working" as const, continueAt: new Date(2026, 11, 17, 17, 30).toISOString() };
  expect(taskWaitingLabel(waiting, localMorning, "en-US")).toMatch(/^Waiting until 5:30/);
  const tomorrow = { ...waiting, continueAt: new Date(2026, 11, 18, 17, 30).toISOString() };
  expect(taskWaitingLabel(tomorrow, localMorning, "en-US")).toMatch(/Waiting until .*Dec 18.*5:30/);
  expect(taskWaitingLabel({ ...waiting, activeRunId: fixture.threadId }, localMorning, "en-US")).toBeUndefined();
  expect(taskWaitingLabel(fixture, localMorning, "en-US")).toBeUndefined();
});

test("a waiting row shows the note and sends Continue now and Stop actions", async () => {
  const task: Task = { ...fixture, status: "working", continueAt: now, next: "Check the draft.", continueNote: "Check the draft and send the review." };
  const onAction = vi.fn();
  const view = await mount(createElement(MemoryRouter, null, createElement(TaskRow, {
    task, bots: [], checking: false, busy: false, reduced: true, onAction, onCheck: vi.fn(),
  })));
  try {
    expect(view.container.textContent).toContain("Waiting until");
    expect(view.container.textContent).toContain(task.continueNote);
    await click(button(view.container, "Continue now"));
    await click(button(view.container, "Stop"));
    expect(onAction.mock.calls).toEqual([[{ action: "continue" }], [{ action: "stop" }]]);
  } finally { view.unmount(); }
});

test("task file chips preview outputs and open the selected file in a task tab", async () => {
  const { TaskPage } = await vi.importActual<typeof import("./task-page")>("./task-page");
  const resources = [
    { artifactId: crypto.randomUUID(), name: "chart.png", mediaType: "image/png", sizeBytes: 128 },
    { artifactId: crypto.randomUUID(), name: "draft.pdf", mediaType: "application/pdf", sizeBytes: 128 },
    { artifactId: crypto.randomUUID(), name: "notes.txt", mediaType: "text/plain", sizeBytes: 128 },
  ] as const;
  const task = { ...fixture, state: "saved" as const, seenAt: now, fileSummary: { files: [...resources], total: 5 } };
  const base = `/tasks/${task.id}`;
  const [chart, draft] = resources;
  const client = new QueryClient();
  client.setQueryData(["file-thumbnail", chart.artifactId], { kind: "image", blob: new Blob([], { type: "image/png" }) });
  mocks.useTask.mockReturnValue({ data: { task, updates: [], resources } });
  mocks.bots = [{ id: task.botId, name: "Writer" }];
  function Location() { return createElement("output", { "data-testid": "location" }, useLocation().search); }
  const view = await mount(createElement(QueryClientProvider, { client }, createElement(MemoryRouter, { initialEntries: ["/tasks"] },
    createElement(Routes, null,
      createElement(Route, { path: "/tasks", element: createElement(TaskRow, {
        task, bots: [], checking: false, busy: false, reduced: true, onAction: vi.fn(), onCheck: vi.fn(),
      }) }),
      createElement(Route, { path: base, element: createElement(TaskPage, { id: task.id }) }),
    ), createElement(Location))));
  try {
    const chips = [...view.container.querySelectorAll<HTMLAnchorElement>('[aria-label="Task files"] a')];
    expect(chips.map((chip) => chip.textContent)).toEqual(resources.map(({ name }) => name));
    expect(chips[0]?.querySelector("img")).not.toBeNull();
    expect(chips[1]?.querySelector("svg.text-red-500")).not.toBeNull();
    expect(view.container.querySelector('[aria-label="2 more files"]')?.textContent).toBe("+2");
    expect(chips[1]?.getAttribute("href")).toBe(`${base}?file=${draft.artifactId}`);
    await click(chips[1]!);
    expect(view.container.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe(draft.name);
    expect(view.container.textContent).toContain(`Viewing ${draft.name}`);
    expect(view.container.querySelector('[data-testid="location"]')?.textContent).toBe("");
    await click(button(view.container, `Close ${draft.name}`));
    expect(view.container.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("Task details");
  } finally {
    view.unmount();
    client.clear();
    mocks.bots = [];
  }
});

test("ignores a file link for an artifact absent from the task's resources", async () => {
  const { TaskPage } = await vi.importActual<typeof import("./task-page")>("./task-page");
  mocks.useTask.mockReturnValue({ data: { task: { ...fixture, seenAt: now }, updates: [], resources: [] } });
  const view = await mount(createElement(MemoryRouter, { initialEntries: [`/tasks/${fixture.id}?file=${crypto.randomUUID()}`] },
    createElement(TaskPage, { id: fixture.id })));
  try {
    expect(button(view.container, "Task details").getAttribute("aria-expanded")).toBe("false");
  } finally { view.unmount(); }
});

test("the task header offers Continue now and keeps Stop when the task is waiting", async () => {
  const { TaskPage } = await vi.importActual<typeof import("./task-page")>("./task-page");
  const task = { ...fixture, status: "working", seenAt: now, continueAt: now, next: "Check the draft." };
  mocks.useTask.mockReturnValue({ data: { task } });
  const view = await mount(createElement(MemoryRouter, null, createElement(TaskPage, { id: fixture.id })));
  try {
    expect(view.container.querySelector("header")?.textContent).toContain("Waiting until");
    expect(view.container.querySelector("header")?.textContent).toContain(task.next);
    await click(button(view.container, "Continue now"));
    await click(button(view.container, "Task options"));
    const stop = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent === "Stop");
    expect(stop).toBeDefined();
    await click(stop!);
    expect(mocks.mutate.mock.calls.map(([input]) => input)).toEqual([
      { id: task.id, input: { action: "continue" } }, { id: task.id, input: { action: "stop" } },
    ]);
  } finally { view.unmount(); }
});

test("uses the same group order, hides empty groups, and searches by title", () => {
  const working = { ...fixture, title: "Budget", status: "working" } as const;
  const failed = { ...fixture, title: "Outline", status: "failed" } as const;
  const stopped = { ...fixture, title: "Survey", status: "stopped" } as const;
  const groups = groupTasks([stopped, failed, working, fixture]);
  expect(groups.map(({ label }) => label)).toEqual(["Ready for review", "Working", "Failed", "Stopped"]);
  expect(filterTasks([fixture, working], " BUD ", "newest")).toEqual([working]);
  expect(taskHasNewActivity(fixture)).toBe(true);
  expect(taskHasNewActivity({ ...fixture, seenAt: now })).toBe(false);
});

test.each([true, false])("keeps remote task rows and only offers CLI bots in the picker (CLI available: %s)", async (withCli) => {
  const remote = { id: fixture.botId, name: "External writer", color: "#102030", avatar: null, runtime: { kind: "agui_remote" } };
  const cli = { ...remote, id: fixture.threadId, name: "CLI writer", runtime: { kind: "cli", provider: "codex" } };
  mocks.bots = withCli ? [remote, cli] : [remote];
  window.localStorage.setItem("ownbot:last-task-bot", remote.id);
  onTestFinished(() => {
    mocks.bots = [];
    window.localStorage.removeItem("ownbot:last-task-bot");
  });
  const view = await mount(createElement(MemoryRouter, null, createElement(TasksPage)));
  try {
    expect(view.container.querySelector('[title="External writer"]')).toBeTruthy();
    await click(button(view.container, "New task"));
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.querySelector('button[aria-label="Bot: External writer"]')).toBeNull();
    if (withCli) {
      await click(button(dialog, "Bot: CLI writer"));
      const menu = document.querySelector('[role="menu"]');
      expect(menu?.textContent).toBe("CLI writer");
    } else {
      expect(dialog.textContent).toContain("Tasks need a provider CLI bot.");
      expect(button(dialog, "Send").disabled).toBe(true);
    }
  } finally { view.unmount(); }
});

test("the composer keeps its text on failure and sends the same draft when saved", async () => {
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0));
  vi.stubGlobal("cancelAnimationFrame", clearTimeout);
  onTestFinished(() => { vi.unstubAllGlobals(); });
  const onCreate = vi.fn().mockRejectedValueOnce(new Error("Create failed")).mockResolvedValueOnce(undefined);
  const onClose = vi.fn();
  const view = await mount(createElement(TaskComposer, {
    open: true, bots: [{ id: fixture.botId, name: "Writer", color: "#102030", avatar: null }],
    lastBot: fixture.botId, onClose, onCreate,
  }));
  try {
    const input = document.querySelector("textarea")!;
    await settled(() => {
      const set = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")!.set!;
      set.call(input, "Prepare the review.\nInclude sources.");
      input.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    await settled(() => input.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true })));
    expect(onCreate).not.toHaveBeenCalled();
    await settled(() => input.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
    expect(onCreate).toHaveBeenCalledWith({ botId: fixture.botId, text: "Prepare the review.\nInclude sources.", start: true });
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Could not create the task");
    expect(input.value).toBe("Prepare the review.\nInclude sources.");
    expect(document.querySelector('[role="menuitem"]')).toBeNull();
    await click(button(document.body, "Send options"));
    const save = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent === "Save for later");
    expect(save).toBeDefined();
    await click(save!);
    expect(onCreate).toHaveBeenLastCalledWith({ botId: fixture.botId, text: "Prepare the review.\nInclude sources.", start: false });
    expect(onClose).toHaveBeenCalledOnce();
  } finally { view.unmount(); }
});

test("the chat task card reads live status, starts a saved task and handles a missing task", async () => {
  mocks.useTask.mockReturnValue({ data: { task: { ...fixture, status: "saved", state: "saved", next: null } } });
  const element = () => createElement(MemoryRouter, null, createElement(ChatTaskCard, { id: fixture.id }));
  const view = await mount(element());
  try {
    expect(view.container.querySelector("a")?.textContent).toBe(fixture.title);
    expect(view.container.textContent).toContain("Up next");
    await click(button(view.container, "Start"));
    expect(mocks.mutate).toHaveBeenCalledWith({ id: fixture.id, input: { action: "start" } });
    mocks.useTask.mockReturnValue({ data: { task: { ...fixture, status: "working", next: "1 of 2 done" } } });
    await view.rerender(element());
    expect(view.container.textContent).toContain("Working");
    expect(view.container.textContent).toContain("1 of 2 done");
    mocks.useTask.mockReturnValue({ data: { task: { ...fixture, status: "working", continueAt: now, next: "Check the draft." } } });
    await view.rerender(element());
    expect(view.container.textContent).toContain("Waiting until");
    expect(view.container.textContent).not.toContain("Working");
    mocks.useTask.mockReturnValue({ data: { task: fixture } });
    await view.rerender(element());
    expect(view.container.textContent).toContain("Ready for review");
    expect(view.container.textContent).toContain(fixture.next);
    expect(view.container.querySelector("button")).toBeNull();
    mocks.useTask.mockReturnValue({ data: { task: fixture }, isError: true, error: new Error("offline") });
    await view.rerender(element());
    expect(view.container.textContent).toContain(fixture.title);
    mocks.useTask.mockReturnValue({ isError: true, error: new Error("offline") });
    await view.rerender(element());
    expect(view.container.textContent).toBe("Could not load this task");
    mocks.useTask.mockReturnValue({ data: { task: fixture }, isError: true, error: new ApiError("not found", 404, { error: "not_found" }) });
    await view.rerender(element());
    expect(view.container.textContent).toBe("Task is no longer available");
  } finally { view.unmount(); }
});

test("a task report links to the task without rendering its approval controls", async () => {
  const view = await mount(createElement(MemoryRouter, null, createElement(ChatTaskReports, { reports: [{
    seq: 4, taskId: fixture.id, runId: fixture.threadId, status: "needs_input", title: fixture.title,
    preview: "Which document should I use?", afterMessageId: null, createdAt: now,
  }] })));
  try {
    expect(view.container.textContent).toContain("Needs input");
    expect(view.container.textContent).toContain("Which document should I use?");
    expect(view.container.querySelector("a")?.getAttribute("href")).toBe("/tasks/" + fixture.id);
    expect(view.container.querySelector("button")).toBeNull();
  } finally { view.unmount(); }
});

test("the row check is separate from its link and Undo submits a reopen", async () => {
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => { finish = resolve; });
  mocks.mutateAsync.mockReturnValueOnce(pending).mockResolvedValueOnce(undefined);
  mocks.toast.mockReturnValue("undo-toast");
  const view = await mount(createElement(MemoryRouter, null, createElement(TasksPage)));
  try {
    const link = view.container.querySelector<HTMLAnchorElement>('a[aria-label="Draft"]')!;
    const check = button(view.container, "Mark Draft as done");
    expect(link.contains(check)).toBe(false);
    await click(check);
    expect(check.getAttribute("aria-checked")).toBe("true");
    expect(mocks.mutateAsync).toHaveBeenCalledWith({ id: fixture.id, input: { action: "done" } });
    await settled(finish);
    const undo = mocks.toast.mock.calls[0]?.[0].actionProps;
    expect(undo.children).toBe("Undo");
    await settled(() => undo.onClick());
    expect(mocks.mutateAsync).toHaveBeenLastCalledWith({ id: fixture.id, input: { action: "reopen" } });
  } finally { view.unmount(); }
});

test("starting a saved task opens the active list", async () => {
  mocks.upNext = [{ ...fixture, title: "Later", state: "saved", status: "saved", next: null }];
  onTestFinished(() => { mocks.upNext = []; });
  mocks.mutateAsync.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(undefined);
  const view = await mount(createElement(MemoryRouter, null, createElement(TasksPage)));
  try {
    const pressed = (name: string) => button(view.container, name).getAttribute("aria-pressed");
    await click(button(view.container, "Up next"));
    await click(button(view.container, "Start"));
    expect(pressed("Up next")).toBe("true");
    await click(button(view.container, "Start"));
    expect(mocks.mutateAsync).toHaveBeenLastCalledWith({ id: fixture.id, input: { action: "start" } });
    expect(pressed("Active")).toBe("true");
  } finally { view.unmount(); }
});

test("marking a task as done on its page offers Undo", async () => {
  const { TaskPage } = await vi.importActual<typeof import("./task-page")>("./task-page");
  mocks.useTask.mockReturnValue({ data: { task: { ...fixture, seenAt: now } } });
  mocks.mutate.mockImplementation((_value, options) => options?.onSuccess?.());
  mocks.toast.mockReturnValue("undo-toast");
  const view = await mount(createElement(MemoryRouter, null, createElement(TaskPage, { id: fixture.id })));
  try {
    await click(button(view.container, "Mark as done"));
    const undo = mocks.toast.mock.calls[0]?.[0].actionProps;
    expect(undo.children).toBe("Undo");
    await settled(() => undo.onClick());
    expect(mocks.closeToast).toHaveBeenCalledWith("undo-toast");
    expect(mocks.mutate.mock.lastCall?.[0]).toEqual({ id: fixture.id, input: { action: "reopen" } });
  } finally { view.unmount(); }
});

test("the failure notice shows the reason and calls retry", async () => {
  const onRetry = vi.fn();
  const view = await mount(createElement(TaskFailedNotice, { bot: { id: fixture.botId, color: "#102030", avatar: null }, reason: "The host restarted or stopped responding during the run.", onRetry, busy: false }));
  try {
    expect(view.container.querySelector('[role="status"]')?.textContent).toContain("The host restarted or stopped responding during the run.");
    await click(button(view.container, "Try again"));
    expect(onRetry).toHaveBeenCalledOnce();
  } finally { view.unmount(); }
});

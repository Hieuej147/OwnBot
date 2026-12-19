import { act, createElement } from "react";
import { AssistantRuntimeProvider, ThreadPrimitive, useExternalStoreRuntime, type ThreadMessage } from "@assistant-ui/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { toThreadMessages } from "@ownbot/client-core";
import { FILE_PREVIEW_SIZE_HEADER, FILE_PREVIEW_TYPE_HEADER, type ComputerPanelStatus, type ScreenAction, type ScreenSession, type TeachDraftCard } from "@ownbot/contracts";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { button, click, field, mount, mountComponent, type as enterText } from "../bots/connectors/test-dom";
import Message from "../chat/message";
import { DraftSkillCard } from "../chat/teach-draft-card";
import { ComputerPanel } from "./computer-panel";
import { ApiError } from "../../api/client";

// jsdom leaves the native dialog top-layer methods unimplemented.
const dialogPrototype = window.HTMLDialogElement.prototype;
dialogPrototype.showModal ??= function () { this.open = true; };
dialogPrototype.close ??= function () { this.open = false; };

const mock = vi.hoisted(() => ({
  generation: 1,
  status: "off" as ComputerPanelStatus["state"],
  pending: [] as { botId: string; takeoverId: string }[],
  attached: true,
  preview: vi.fn(), post: vi.fn(), refresh: vi.fn(), manage: vi.fn(),
  teach: { get: vi.fn(), start: vi.fn(), stop: vi.fn(), save: vi.fn(), test: vi.fn(), discard: vi.fn(), routine: vi.fn(), protectedInput: vi.fn() },
  runtime: { kind: "cli", provider: "claude" } as { kind: string; provider: string },
}));
vi.mock("../../lib/bots/queries", () => ({ useBotList: () => ({ data: [{ id: "bot", runtime: mock.runtime }] }) }));
vi.mock("../../lib/panel/computer-queries", () => ({
  computerStatusKey: () => ["status"],
  pendingTakeoversKey: ["takeovers"],
  computerScreenStatusKey: () => ["status", "desktop"],
  useComputerScreenStatus: () => ({ data: { state: mock.status, generation: mock.generation, desktopAttached: mock.attached } }),
  usePendingTakeovers: () => ({ data: { items: mock.pending } }),
}));
vi.mock("../../api/sandbox-screen", () => ({ postScreenAction: mock.post, viewScreenIfAttached: mock.preview, refreshScreen: mock.refresh, postComputerAction: mock.manage }));
vi.mock("../../api/teach-task", () => ({
  getTeaching: mock.teach.get, startTeaching: mock.teach.start, stopTeaching: mock.teach.stop,
  saveTeaching: mock.teach.save, testTeaching: mock.teach.test, discardTeaching: mock.teach.discard,
  sendTeachingProtectedInput: mock.teach.protectedInput,
}));
vi.mock("../../api/routines", async (original) => ({
  ...await original<typeof import("../../api/routines")>(), createRoutine: mock.teach.routine,
}));
vi.mock("../../lib/panel/computer-owner", async (original) => ({
  ...await original<typeof import("../../lib/panel/computer-owner")>(),
  useWorkspaceFiles: (_botId: string, path: string) => ({
    data: {
      entries: path === "." ? [{ path: "nested folder", type: "directory" }]
        : [{ path: "bytes + %.bin", type: "file", size: 2 }, { path: "large", type: "file", size: 25_000_001 }],
      truncated: false,
    },
  }),
}));

const botId = "bot";
mock.teach.get.mockResolvedValue(null);
const frameSelector = 'iframe[title="Bot computer screen"]';
function session(mode: ScreenSession["mode"], capability: string = mode): ScreenSession {
  return { mode, expiresAt: new Date(Date.now() + 120_000).toISOString(), url: `https://screen.example.test/screen/${capability}/embed.html` };
}
function Panel({ id = botId }: { id?: string }) {
  return createElement(MemoryRouter, null, createElement(ComputerPanel, { botId: id, botName: "Bot" }));
}

beforeEach(() => { mock.preview.mockImplementation(async () => session("view")); });

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  mock.post.mockReset();
  mock.preview.mockReset();
  mock.attached = true;
  mock.refresh.mockReset();
  mock.manage.mockReset();
  mock.manage.mockResolvedValue({ state: "running", generation: 1 });
  for (const fn of Object.values(mock.teach)) fn.mockReset();
  mock.teach.get.mockResolvedValue(null);
  mock.pending = [];
  mock.generation = 1;
  mock.runtime = { kind: "cli", provider: "claude" };
});

test("offers teaching only for a provider that can draft the taught task", async () => {
  mock.status = "running";
  mock.runtime = { kind: "cli", provider: "opencode" };
  const mounted = await mountComponent(Panel, {});
  try {
    await click(button(mounted.container, "Open"));
    const dialog = mounted.container.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.textContent).toContain("Stop computer");
    expect(dialog.textContent).not.toContain("Teach a task");
  } finally {
    mounted.unmount();
  }
});

test("a saved teaching draft is readable without Teach actions after switching to remote", async () => {
  mock.runtime = { kind: "agui_remote", provider: "" };
  const card: TeachDraftCard = {
    botId, sessionId: "11111111-1111-4111-8111-111111111111", truncated: false,
    draft: { name: "export-report", description: "Export the report", whenToUse: "When requested",
      steps: ["Click Export"], inputs: [], checks: [], askFirst: [], source: "teach_task" },
  };
  const mounted = await mountComponent(DraftSkillCard, { card });
  try {
    expect(mounted.container.querySelector("ol")?.textContent).toBe("Click Export");
    expect(mounted.container.querySelector("button")).toBeNull();
    expect(mock.teach.get).not.toHaveBeenCalled();
  } finally { mounted.unmount(); }
});

test("starts teaching from the screen and lets the owner edit, schedule, test and save a draft", async () => {
  mock.status = "running";
  const control = session("control");
  mock.post.mockImplementation(async (_bot: string, action: ScreenAction) => action === "control" ? control : session("view"));
  const id = "11111111-1111-4111-8111-111111111111";
  const inbox = "22222222-2222-4222-8222-222222222222";
  const goal = "Export the sales list";
  const fields = { name: "export-list", inputs: ["Sales report date"], description: "Export the sales list", whenToUse: "On request", steps: ["Click Export"], checks: [], askFirst: [] };
  mock.teach.start.mockResolvedValue({ id, status: "recording", goal, expiresAt: Date.now() + 120_000 });
  mock.teach.stop.mockImplementation(async () => {
    const result = { id, status: "draft", draft: { ...fields, source: "teach_task" }, truncated: false, threadId: inbox };
    mock.teach.get.mockResolvedValue(result);
    return result;
  });
  mock.teach.test.mockResolvedValue({ threadId: id, runId: id });
  mock.teach.save.mockResolvedValue({ id, status: "saved", skillId: id, name: fields.name });
  mock.teach.routine.mockResolvedValue({ id });
  vi.stubGlobal("FormData", window.FormData);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0));
  const card: TeachDraftCard = { botId, sessionId: id, draft: { ...fields, source: "teach_task" }, truncated: false };
  const history = toThreadMessages([{
    id, role: "assistant", parentId: null, content: fields.description, teachDraft: card,
    createdAt: "2026-12-10T00:00:00Z", reactions: [],
  }], id).messages.map(({ message }) => message);
  function Chat() {
    const { pathname, search } = useLocation();
    const path = `${pathname}${search}`;
    const landed = path === `/c/${inbox}?message=${id}`;
    const runtime = useExternalStoreRuntime({
      messages: landed ? history : [], convertMessage: (message: ThreadMessage) => message, onNew: async () => {},
    });
    return createElement("main", { "data-path": path }, createElement(AssistantRuntimeProvider, { runtime },
      createElement(ThreadPrimitive.Root, null,
        createElement(ThreadPrimitive.Messages, { children: () => createElement(Message) }),
      ),
    ));
  }
  const Demo = () => createElement(MemoryRouter, null,
    createElement(ComputerPanel, { botId, botName: "Bot" }),
    createElement(Chat),
  );
  const mounted = await mountComponent(Demo, {});
  try {
    expect(mounted.container.querySelector("main")?.textContent).toBe("");
    await click(button(mounted.container, "Open"));
    const dialog = mounted.container.querySelector<HTMLElement>('[role="dialog"]')!;
    await click(button(dialog, "Teach a task"));
    await enterText(field(dialog, "What result will you show?"), goal);
    await click(button(dialog, "Start recording"));
    expect(mock.teach.start).toHaveBeenCalledExactlyOnceWith(botId, goal, control);
    expect(dialog.textContent).toContain("Recording your demonstration");
    const protectedField = field(dialog, "Protected input");
    expect(protectedField.type).toBe("password");
    await enterText(protectedField, "private-demo-code");
    await click(button(dialog, "Send protected input"));
    expect(mock.teach.protectedInput).toHaveBeenCalledExactlyOnceWith(botId, id, "private-demo-code");
    expect(protectedField.value).toBe("");
    expect(dialog.textContent).not.toContain("private-demo-code");
    await click(button(dialog, "Stop teaching"));
    expect(mock.teach.stop).toHaveBeenCalledExactlyOnceWith(botId, id);
    expect(mock.post).toHaveBeenLastCalledWith(botId, "release", undefined);
    expect(mounted.container.querySelector("[role=dialog]")).toBeNull();
    const chat = mounted.container.querySelector("main")!;
    expect(chat.dataset.path).toBe(`/c/${inbox}?message=${id}`);
    expect(chat.querySelector("ol")?.textContent).toBe("Click Export");
    expect(chat.textContent).toContain("Sales report date");
    await vi.waitFor(() => expect(button(chat, "Edit")).toBeDefined());
    await click(button(chat, "Edit"));
    const edited = { ...fields, description: "Export the reviewed sales list" };
    await enterText(field(chat, "Description"), edited.description);
    await click(button(chat, "Done editing"));
    await click(button(chat, "Add to routine"));
    expect(field(chat, "Name").value).toBe(fields.name);
    expect(field<HTMLTextAreaElement>(chat, "Instruction").value).toContain(edited.description);
    expect(mock.teach.routine).not.toHaveBeenCalled();
    await click(button(chat, "Save routine"));
    expect(mock.teach.routine).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      botId, name: fields.name, prompt: expect.stringContaining(edited.description), crons: [expect.any(String)],
    }));
    expect(chat.textContent).toContain("Routine created");
    await click(button(chat, "Test"));
    expect(mock.teach.test).toHaveBeenCalledExactlyOnceWith(botId, id, edited);
    expect(chat.textContent).toContain("Open test run");
    await click(button(chat, "Save"));
    expect(mock.teach.save).toHaveBeenCalledExactlyOnceWith(botId, id, edited);
    expect(chat.textContent).toContain(`Saved skill`);
  } finally {
    mounted.unmount();
  }
});

test("wakes only on an explicit click and coalesces duplicate clicks during boot", async () => {
  mock.status = "suspended";
  let finish!: (status: ComputerPanelStatus) => void;
  mock.manage.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  const mounted = await mountComponent(Panel, {});
  try {
    expect(mock.manage).not.toHaveBeenCalled();
    const wake = button(mounted.container, "Wake");
    await act(async () => { wake.click(); wake.click(); });
    expect(mock.manage).toHaveBeenCalledExactlyOnceWith(botId, "wake");
    expect(mounted.container.textContent).toContain("Starting…");
    await act(async () => { finish({ state: "running", generation: 2 }); });
  } finally {
    mounted.unmount();
  }
});

test("Stop computer reports a busy computer and sends only the lifecycle stop action", async () => {
  mock.status = "running";
  let refuseStop!: (reason: Error) => void;
  const stopped = new Promise((_, reject) => { refuseStop = reject; });
  mock.manage.mockImplementation(async (_id, action) => {
    if (action === "stop") return stopped;
    return { state: "running", generation: 1 };
  });
  const mounted = await mountComponent(Panel, {});
  try {
    await click(button(mounted.container, "Open"));
    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
    const stop = button(dialog, "Stop computer");
    await act(async () => { stop.click(); stop.click(); });
    expect(stop.disabled).toBe(true);
    await act(async () => { refuseStop(new ApiError("busy", 409, { error: "busy" })); });
    expect(dialog.textContent).toContain("The bot is using the computer. Stop the run in the chat first.");
    expect(mock.manage.mock.calls.filter(([, action]) => action !== "heartbeat")).toEqual([[botId, "stop"]]);
    expect(mock.preview).toHaveBeenCalledExactlyOnceWith(botId);
    expect(mock.post).not.toHaveBeenCalled();
  } finally {
    mounted.unmount();
  }
});

test("heartbeats stop while hidden and resume only while mounted and visible", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  mock.status = "running";
  mock.refresh.mockResolvedValue(session("view"));
  mock.manage.mockResolvedValue({ state: "running", generation: 1 });
  const mounted = await mountComponent(Panel, {});
  try {
    const heartbeats = () => mock.manage.mock.calls.filter(([, action]) => action === "heartbeat");
    expect(heartbeats()).toHaveLength(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(heartbeats()).toHaveLength(2);
    visibility.mockReturnValue("hidden");
    document.dispatchEvent(new window.Event("visibilitychange"));
    expect(heartbeats()[0]![2].aborted).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
    expect(heartbeats()).toHaveLength(2);
    visibility.mockReturnValue("visible");
    document.dispatchEvent(new window.Event("visibilitychange"));
    expect(heartbeats()).toHaveLength(3);
    mounted.unmount();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(heartbeats()).toHaveLength(3);
  } finally {
    visibility.mockRestore();
    if (mounted.container.isConnected) mounted.unmount();
  }
});

test.each([
  ["off", "Off"],
  ["suspended", "Asleep"],
  ["starting", "Starting…"],
  ["error", "The computer could not start"],
  ["firewall_required", "Web access requires the host firewall"],
  ["unavailable", "Computer screens are unavailable"],
] as const)("the preview card presents %s without opening a screen session", async (state, copy) => {
  mock.status = state;
  const mounted = await mountComponent(Panel, {});
  try {
    expect(mounted.container.textContent).toContain(copy);
    expect(mounted.container.querySelector(frameSelector)).toBeNull();
    expect(mock.post).not.toHaveBeenCalled();
    expect(mock.preview).not.toHaveBeenCalled();
    expect(mounted.container.querySelector('a[href="/bots/bot/sandbox#website-logins"]')?.textContent).toBe("Website logins");
  } finally {
    mounted.unmount();
  }
});

test("an off desktop offers an explicit open and a status update connects the preview", async () => {
  const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
  const client = new QueryClient();
  const panel = () => createElement(QueryClientProvider, { client }, createElement(Panel));
  mock.status = "running";
  mock.attached = false;
  const mounted = await mount(panel());
  try {
    const offCopy = "The bot is working without a screen.";
    expect(mounted.container.querySelector('[role="status"]')?.textContent).toBe(offCopy);
    expect(mounted.container.querySelector(frameSelector)).toBeNull();
    const open = button(mounted.container, "Open screen");
    open.focus();
    expect(mock.preview).not.toHaveBeenCalled();
    expect(mock.post).not.toHaveBeenCalled();

    mock.attached = true;
    await mounted.rerender(panel());
    expect(mock.preview).toHaveBeenCalledExactlyOnceWith(botId);
    expect(mounted.container.querySelector(frameSelector)).not.toBeNull();
    expect(document.activeElement).toBe(button(mounted.container, "Open"));

    mock.generation += 1;
    mock.attached = false;
    await mounted.rerender(panel());
    expect(mounted.container.querySelector(frameSelector)).toBeNull();
    expect(mounted.container.querySelector('[role="status"]')?.textContent).toBe(offCopy);
    expect(mock.preview).toHaveBeenCalledOnce();
    expect(mock.post).not.toHaveBeenCalled();

    mock.post.mockResolvedValueOnce(session("view"));
    await click(button(mounted.container, "Open screen"));
    expect(mock.post).toHaveBeenCalledExactlyOnceWith(botId, "view", undefined);
    expect(mounted.container.querySelector(frameSelector)).not.toBeNull();
  } finally {
    mounted.unmount();
  }
});

test.each(["done", "skip"] as const)("the overlay opens from the preview, runs control and release, and answers a takeover with %s", async (action) => {
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0));
  vi.stubGlobal("cancelAnimationFrame", clearTimeout);
  mock.status = "running";
  mock.pending = [{ botId, takeoverId: "takeover" }];
  mock.post.mockImplementation(async (_botId: string, name: ScreenAction) => session(name === "control" ? "control" : "view"));
  const mounted = await mountComponent(Panel, {});
  try {
    expect(mock.preview).toHaveBeenCalledExactlyOnceWith(botId);
    const previewFrame = mounted.container.querySelector(frameSelector);
    expect(previewFrame?.getAttribute("sandbox")).toBe("allow-scripts allow-pointer-lock");
    expect(previewFrame?.getAttribute("tabindex")).toBe("-1");
    expect(mounted.container.textContent).toContain("Needs you");

    await click(button(mounted.container, "Open"));
    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.textContent).toContain("Needs you");
    const frame = () => dialog.querySelector<HTMLIFrameElement>(frameSelector);
    expect(frame()?.getAttribute("tabindex")).toBe("-1");
    expect(frame()).toBe(previewFrame);
    await click(button(dialog, "Take control"));
    expect(frame()).not.toBe(previewFrame);
    expect(mock.post).toHaveBeenLastCalledWith(botId, "control", undefined);
    expect(dialog.textContent).toContain("You have control");
    expect(frame()?.getAttribute("tabindex")).toBeNull();
    const controlFrame = frame()!;
    const input = vi.spyOn(controlFrame.contentWindow!, "postMessage");
    await click(button(dialog, "Close"));
    expect(controlFrame.hasAttribute("inert")).toBe(true);
    expect(input).toHaveBeenLastCalledWith({ ownbotScreenInput: false }, "*");
    await click(button(mounted.container, "Open"));
    expect(frame()).toBe(controlFrame);
    expect(controlFrame.hasAttribute("inert")).toBe(false);
    expect(input).toHaveBeenLastCalledWith({ ownbotScreenInput: true }, "*");
    await click(button(dialog, "Release control"));
    expect(mock.post).toHaveBeenLastCalledWith(botId, "release", undefined);
    expect(frame()?.getAttribute("tabindex")).toBe("-1");
    await click(button(dialog, action === "done" ? "I am done" : "Skip"));
    expect(mock.post).toHaveBeenLastCalledWith(botId, action, "takeover");
  } finally {
    mounted.unmount();
  }
});

test("a refused screen can be retried", async () => {
  mock.status = "running";
  mock.preview.mockRejectedValueOnce(new Error("unavailable")).mockResolvedValueOnce(session("view"));
  const mounted = await mountComponent(Panel, {});
  try {
    expect(mounted.container.querySelector('[role="alert"]')?.textContent).toContain("Could not connect");
    await click(button(mounted.container, "Try again"));
    expect(mounted.container.querySelector(frameSelector)).not.toBeNull();
  } finally {
    mounted.unmount();
  }
});

test("the Files tab opens previews inside the overlay and offers eligible downloads", async () => {
  vi.stubGlobal("MutationObserver", window.MutationObserver);
  vi.stubGlobal("getComputedStyle", window.getComputedStyle.bind(window));
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0));
  vi.stubGlobal("cancelAnimationFrame", clearTimeout);
  const fetch = vi.fn(async () => new Response(null, { headers: {
    [FILE_PREVIEW_SIZE_HEADER]: "2", [FILE_PREVIEW_TYPE_HEADER]: "unsupported", "content-length": "0",
  } }));
  vi.stubGlobal("fetch", fetch);
  mock.status = "running";
  const mounted = await mountComponent(Panel, {});
  try {
    await click(button(mounted.container, "Open"));
    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
    await click(button(dialog, "Files"));
    expect(dialog.querySelector(frameSelector)?.closest(".hidden")).not.toBeNull();
    await click(button(dialog, "nested folder"));
    expect(dialog.textContent).toContain("/workspace/nested folder");
    await click(button(dialog, "Preview bytes + %.bin"));
    const preview = dialog.querySelector<HTMLElement>('[role="dialog"]')!;
    const link = preview.querySelector<HTMLAnchorElement>("a[download]");
    expect(link?.getAttribute("aria-label")).toBe("Download bytes + %.bin");
    expect(new URL(link!.href).searchParams.get("path")).toBe("nested folder/bytes + %.bin");
    expect(fetch).toHaveBeenCalledExactlyOnceWith("/api/bots/bot/sandbox/files/download?path=nested+folder%2Fbytes+%2B+%25.bin&preview=1", expect.anything());
    expect(preview.textContent).toContain("This file type cannot be previewed.");
    await click(button(preview, "Close"));
    expect(dialog.textContent).toContain("Over 25 MB");
    await click(button(dialog, "Preview large"));
    const largePreview = dialog.querySelector<HTMLElement>('[role="dialog"]:not([data-ending-style])')!;
    expect(largePreview.textContent).toContain("This file exceeds the 25 MB download limit.");
    expect(dialog.querySelector("a[download]")).toBeNull();
    expect(fetch).toHaveBeenCalledOnce();
    await click(button(largePreview, "Close"));
    await click(button(dialog, "Up"));
    expect(button(dialog, "nested folder")).toBeDefined();
  } finally {
    mounted.unmount();
  }
});

test("the overlay keeps one active iframe and returns to the preview card on close", async () => {
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0));
  vi.stubGlobal("cancelAnimationFrame", clearTimeout);
  mock.status = "running";
  const mounted = await mountComponent(Panel, {});
  try {
    const frame = mounted.container.querySelector<HTMLIFrameElement>(frameSelector)!;
    const frameWindow = frame.contentWindow;
    expect(frame).not.toBeNull();
    await click(button(mounted.container, "Open"));
    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.querySelector(frameSelector)).toBe(frame);
    expect(frame.contentWindow).toBe(frameWindow);
    expect(document.body.querySelectorAll(frameSelector)).toHaveLength(1);
    await click(button(dialog, "Close"));
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(mounted.container.querySelector(frameSelector)).toBe(frame);
    expect(frame.contentWindow).toBe(frameWindow);
    expect(mock.preview).toHaveBeenCalledTimes(1);
    expect(mock.post).not.toHaveBeenCalled();
  } finally {
    mounted.unmount();
  }
});

test("refreshes the iframe fifteen seconds before the capability expires", async () => {
  mock.status = "running";
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const first = session("view");
  mock.preview.mockResolvedValue(first);
  mock.refresh.mockImplementation(async () => session("view", "fresh"));
  const mounting = mountComponent(Panel, {});
  // mountComponent dynamically loads the query client before the helper schedules its barrier.
  await vi.dynamicImportSettled();
  await vi.advanceTimersByTimeAsync(0);
  const mounted = await mounting;
  try {
    const iframe = mounted.container.querySelector(frameSelector);
    await act(async () => vi.advanceTimersByTimeAsync(104_999));
    expect(mock.refresh).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(mock.refresh).toHaveBeenCalledExactlyOnceWith(botId, first);
    expect(mock.preview).toHaveBeenCalledTimes(1);
    expect(mock.post).not.toHaveBeenCalled();
    expect(mounted.container.querySelector(frameSelector)).not.toBe(iframe);
    expect(mounted.container.querySelector(frameSelector)?.getAttribute("src")).toContain("/fresh/");
  } finally {
    mounted.unmount();
  }
});

test("a disconnected frame is replaced exactly once by retry", async () => {
  mock.status = "running";
  mock.refresh.mockResolvedValueOnce(session("view", "retry"));
  const mounted = await mountComponent(Panel, {});
  try {
    await click(button(mounted.container, "Open"));
    const frame = mounted.container.querySelector<HTMLIFrameElement>(frameSelector)!;
    await act(async () => {
      window.dispatchEvent(new window.MessageEvent("message", {
        data: { ownbotScreen: "disconnected" }, origin: "null", source: frame.contentWindow,
      }));
    });
    await click(button(mounted.container, "Retry screen"));
    expect(mounted.container.querySelector(frameSelector)).not.toBe(frame);
    expect(mock.refresh).toHaveBeenCalledOnce();
    expect(mock.post).not.toHaveBeenCalled();
  } finally {
    mounted.unmount();
  }
});

test("a preview whose screen closes asks for a fresh screen once by itself", async () => {
  mock.status = "running";
  mock.refresh.mockResolvedValue(session("view", "again"));
  const mounted = await mountComponent(Panel, {});
  const disconnect = (frame: HTMLIFrameElement) => act(async () => {
    window.dispatchEvent(new window.MessageEvent("message", {
      data: { ownbotScreen: "disconnected" }, origin: "null", source: frame.contentWindow,
    }));
  });
  try {
    // The computer was replaced under the same generation (a new image): the old screen is gone.
    const first = mounted.container.querySelector<HTMLIFrameElement>(frameSelector)!;
    await disconnect(first);
    const second = mounted.container.querySelector<HTMLIFrameElement>(frameSelector)!;
    expect(second).not.toBe(first);
    expect(second.getAttribute("src")).toContain("/again/");
    // A screen that closes again is shown as closed: no retry loop.
    await disconnect(second);
    expect(mounted.container.querySelector(frameSelector)).toBe(second);
    expect(mock.refresh).toHaveBeenCalledOnce();
    expect(mock.post).not.toHaveBeenCalled();
  } finally {
    mounted.unmount();
  }
});

test("generation and bot changes discard old frames and request a fresh view", async () => {
  const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
  const client = new QueryClient();
  const panel = (id: string) => createElement(QueryClientProvider, { client }, createElement(Panel, { id }));
  mock.status = "running";
  const mounted = await mount(panel(botId));
  try {
    const first = mounted.container.querySelector(frameSelector);
    mock.generation += 1;
    await mounted.rerender(panel(botId));
    const second = mounted.container.querySelector(frameSelector);
    expect(second).not.toBe(first);
    await mounted.rerender(panel("other"));
    expect(mounted.container.querySelector(frameSelector)).not.toBe(second);
    expect(mock.preview.mock.calls).toEqual([[botId], [botId], ["other"]]);
    expect(mock.post).not.toHaveBeenCalled();
  } finally {
    mounted.unmount();
  }
});

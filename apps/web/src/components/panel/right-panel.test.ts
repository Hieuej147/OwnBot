import { button, click, field, mount, settled, type, type Mounted } from "../bots/connectors/test-dom";
import { createElement, useState } from "react";
import { QueryClient, QueryClientProvider, notifyManager } from "@tanstack/react-query";
import { createMemoryRouter, Outlet, Route, RouterProvider, createRoutesFromElements } from "react-router-dom";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { FILE_PREVIEW_SIZE_HEADER, FILE_PREVIEW_TYPE_HEADER, type Attachment, type ComputerPanelStatus } from "@ownbot/contracts";
import type { Bot } from "../../api/bots";
import { paths, readShellUrl } from "../../app/routes";
import type { AppFrame } from "../../app/use-app-frame";
import { useShellNavigation } from "../../app/use-shell-navigation";
import { createRunErrorStore, RunErrorProvider } from "../../lib/chat/run-errors";
import { computerStatusKey } from "../../lib/panel/computer-queries";
import { availablePanelFaces, panelTabId } from "../../lib/panel/side-panel-state";
import BotPage from "../../pages/bots/bot-page";
import ChatPage from "../../pages/chat/chat-page";
import { DraftGuard } from "../account/draft-guard";
import ChatPane from "../chat/chat-pane";
import FileChips from "../chat/file-chips";
import { TooltipProvider } from "../ui/tooltip";
import { RightPanel, type RightPanelProps } from "./right-panel";

vi.mock("../bots/bot-avatar", () => ({ Avatar: () => createElement("span", { "data-avatar": true }) }));
vi.mock("../bots/avatar-studio", () => ({ default: () => createElement("p", null, "Studio") }));
vi.mock("../chat/chat-workspace", () => ({
  default: ({ children }: { children: React.ReactNode }) => createElement("div", { "data-testid": "chat-workspace" }, children),
}));
vi.mock("@assistant-ui/react", async (original) => ({
  ...await original<typeof import("@assistant-ui/react")>(),
  useAuiState: (select: (state: { threadListItem: { title: string; id: string }; thread: { isRunning: boolean; messages: [] } }) => unknown) =>
    select({ threadListItem: { title: "Main", id: "chat" }, thread: { isRunning: false, messages: [] } }),
}));
vi.mock("../chat/chat", () => ({
  default: () => createElement(FileChips, { attachments: [report, notes] }),
}));
vi.mock("../chat/chat-tabs", () => ({ default: () => null }));
vi.mock("../chat/voice-call", () => ({ default: () => null }));
vi.mock("../export/export-menu", () => ({ default: () => null }));
vi.mock("../../lib/panel/computer-prewarm", () => ({ useComputerPrewarm: () => {} }));

notifyManager.setScheduler(queueMicrotask);
const botId = "33333333-3333-4333-8333-333333333333";
const threadId = "44444444-4444-4444-8444-444444444444";
const userId = "55555555-5555-4555-8555-555555555555";
const report: Attachment = {
  artifactId: "11111111-1111-4111-8111-111111111111", name: "Report.txt", mediaType: "text/plain", sizeBytes: 12,
};
const notes: Attachment = {
  artifactId: "22222222-2222-4222-8222-222222222222", name: "Notes.txt", mediaType: "text/plain", sizeBytes: 12,
};
const bot: Bot = {
  id: botId,
  name: "Assistant",
  description: "Daily helper",
  instructions: "Be helpful",
  modelId: null,
  thinkingLevel: "high",
  reasoningDisplay: "on",
  runtime: { kind: "cli", provider: null },
  color: "#000000",
  avatar: null,
  pinned: false,
 
  lastActivityAt: null,
  lastMessagePreview: null,
  activity: { running: null, lastFailure: null, chats: [] },
  unreadChats: 0, pendingApprovals: 0,
};

let mobileMatches = false;
let role: "owner" | "member";
let groupChat: boolean;
let computerStatus: ComputerPanelStatus;
let mounted: Mounted | undefined;
let client: QueryClient;

beforeEach(() => {
  window.localStorage.clear();
  mobileMatches = false;
  role = "owner";
  groupChat = false;
  computerStatus = { state: "off" };
  for (const key of ["Node", "NodeFilter", "Element", "Event", "CustomEvent", "MutationObserver", "HTMLInputElement"] as const) {
    vi.stubGlobal(key, window[key]);
  }
  vi.stubGlobal("getComputedStyle", window.getComputedStyle.bind(window));
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0));
  vi.stubGlobal("cancelAnimationFrame", clearTimeout);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => ({
      matches: query.includes("max-width: 767px") ? mobileMatches : false,
      media: query,
      addEventListener() {},
      removeEventListener() {},
    }),
  });
  const thread = { id: threadId, botId, title: "Main", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", archivedAt: null };
  vi.stubGlobal("fetch", vi.fn(async (url: RequestInfo | URL) => {
    const text = String(url);
    if (text.endsWith("/content?preview=1")) return new Response("Preview text", { headers: {
      [FILE_PREVIEW_TYPE_HEADER]: "text/plain", [FILE_PREVIEW_SIZE_HEADER]: "12", "content-length": "12",
    } });
    if (text.endsWith("/api/me")) return {
      ok: true, status: 200, json: async () => ({ user: { id: userId, email: "user@example.com", name: null, role }, timezone: "UTC" }),
    } as Response;
    if (text.endsWith(`/channels/execution-threads/${threadId}`)) return {
      ok: true, status: 200, json: async () => groupChat ? { channelId: threadId, channelName: "Project", botId } : null,
    } as Response;
    if (text.endsWith(`/bots/${botId}/threads/inbox`)) return { ok: true, status: 200, json: async () => ({ thread }) } as Response;
    if (text.endsWith(`/threads/${threadId}`)) return { ok: true, status: 200, json: async () => ({ thread }) } as Response;
    if (text.endsWith(`/bots/${botId}/sandbox/screen/status`)) return { ok: true, status: 200, json: async () => computerStatus } as Response;
    if (text.endsWith(`/bots/${botId}/sandbox/screen/status?desktop=1`)) return {
      ok: true, status: 200, json: async () => ({ ...computerStatus, desktopAttached: false }),
    } as Response;
    if (text.endsWith("/api/sandbox/takeovers")) return { ok: true, status: 200, json: async () => ({ items: [] }) } as Response;
    if (text.endsWith(`/bots/${botId}/sandbox/files?path=.`)) {
      return { ok: true, status: 200, json: async () => ({ entries: [], truncated: false }) } as Response;
    }
    if (text.endsWith(`/bots/${botId}/sandbox/egress`)) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          available: true,
          webAccess: true,
          enabled: false,
          hosts: [],
          effectiveHosts: [],
          blockedByOperator: [],
          revision: 1,
        }),
      } as Response;
    }
    if (text.endsWith(`/bots/${botId}/website-logins`)) return { ok: true, status: 200, json: async () => ({ logins: [] }) } as Response;
    return { ok: true, status: 200, json: async () => ({}) } as Response;
  }));
});

afterEach(async () => {
  mounted?.unmount();
  mounted = undefined;
  await settled(() => {});
  client?.clear();
  vi.unstubAllGlobals();
});

async function show(element: ReturnType<typeof createElement>, cachedStatus?: ComputerPanelStatus) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  if (cachedStatus) client.setQueryData(computerStatusKey(botId), cachedStatus);
  mounted = await mount(createElement(QueryClientProvider, { client }, createElement(TooltipProvider, null,
    createElement(RunErrorProvider, { store: createRunErrorStore(), children: element }))));
  return document.body;
}

function PanelHarness(props: Partial<RightPanelProps>) {
  const [tabs, setTabs] = useState<RightPanelProps["tabs"]>(props.tabs ?? ["computer"]);
  const [active, setActive] = useState<RightPanelProps["active"]>(props.active ?? "computer");
  const [open, setOpen] = useState(props.open ?? true);
  const [expanded, setExpanded] = useState(false);
  const [section, setSection] = useState<RightPanelProps["settingsSection"]>(props.settingsSection ?? null);

  return createElement(DraftGuard, { blockNavigation: open, children: createElement(RightPanel, {
    ...props,
    bot: props.bot ?? bot,
    motion: "idle",
    availableFaces: props.availableFaces ?? ["computer", "files", "routines", "settings"],
    open,
    tabs,
    active,
    expanded,
    onToggleExpanded: () => setExpanded((value) => !value),
    onSelectTab: setActive,
    onOpenFace: (face) => {
      setTabs((prev) => (prev.includes(face) ? prev : [...prev, face]));
      setActive(face);
      setOpen(true);
    },
    onCloseTab: (id) => {
      setTabs((prev) => {
        const next = prev.filter((item) => panelTabId(item) !== id);
        if (active === id) setActive(next[0] ? panelTabId(next[0]) : null);
        return next;
      });
    },
    onClosePanel: () => setOpen(false),
    settingsSection: section,
    onSettingsSection: setSection,
    onSaveBot: async () => {},
    onAppearanceChange: async () => {},
    onAccountSettings: () => {},
  }) });
}

function chatPane(currentBot = bot) {
  const router = createMemoryRouter([{
    path: "*",
    element: createElement(ChatPane, {
      bot: currentBot, threadId, now: 0, openComputerFromLink: false, motion: "idle", chatMotion: () => "idle" as const,
      onSaveBot: async () => {}, onAppearanceChange: async () => {}, onAccountSettings: () => {},
      onRunActivity: () => {}, onApprovalAnswered: () => {}, onRunCompleted: () => {}, onRunFinished: () => {},
    }),
  }]);
  return createElement(RouterProvider, { router });
}

test("chips open and refocus distinct file tabs beside fixed faces, with keyboard selection and download", async () => {
  window.localStorage.setItem(`ownbot.side-panel.v1:${userId}:${botId}`, JSON.stringify({
    open: true, tabs: ["settings"], active: "settings",
  }));
  const body = await show(chatPane());
  await click(button(body, "Preview Report.txt"));
  const preview = body.querySelector('[role="tabpanel"]')!;
  expect(body.querySelector('[role="dialog"]')).toBeNull();
  expect(preview.querySelector("h2")?.textContent).toBe(report.name);
  expect(preview.querySelector("pre")?.textContent).toBe("Preview text");
  expect(preview.textContent).toContain("12 B");
  expect(preview.querySelector("a[download]")?.getAttribute("href")).toBe(`/api/artifacts/${report.artifactId}/content`);
  expect(button(body, report.name).title).toBe(report.name);
  expect(button(body, report.name).getAttribute("aria-selected")).toBe("true");

  await click(button(body, "Preview Notes.txt"));
  expect(button(body, notes.name).getAttribute("aria-selected")).toBe("true");
  await click(button(body, "Preview Report.txt"));
  expect(body.querySelectorAll('[role="tab"]')).toHaveLength(3);
  expect(button(body, report.name).getAttribute("aria-selected")).toBe("true");

  await settled(() => button(body, report.name).dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })));
  expect(button(body, "Agent settings").getAttribute("aria-selected")).toBe("true");
  expect(document.activeElement).toBe(button(body, "Agent settings"));
  await click(button(body, "Close Notes.txt"));
  await click(button(body, "Close Report.txt"));
  expect(body.querySelectorAll('[role="tab"]')).toHaveLength(1);
  expect(button(body, "Agent settings").getAttribute("aria-selected")).toBe("true");
});

test("a chip opens the mobile sheet with no fixed faces, and closing the last tab dismisses it", async () => {
  mobileMatches = true;
  role = "member";
  const body = await show(chatPane());
  await click(button(body, "Preview Report.txt"));
  const sheet = body.querySelector<HTMLElement>('[data-slot="sheet-content"]')!;
  expect(sheet.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe(report.name);
  expect(sheet.querySelector('[role="tabpanel"] pre')?.textContent).toBe("Preview text");
  expect(sheet.querySelector('button[aria-label="Add panel"]')).toBeNull();
  await click(button(sheet, "Close Report.txt"));
  expect(body.querySelector('[data-slot="sheet-content"]')).toBeNull();
});

test("opening a file from the chat respects unsaved settings", async () => {
  const body = await show(chatPane());
  await click(button(body, "Bot settings"));
  const general = body.querySelector<HTMLElement>('aside[aria-label="Right panel"]')!;
  const item = [...general.querySelectorAll("button")].find((candidate) => candidate.textContent?.startsWith("General"))!;
  await click(item);
  await type(field(body, "Name"), "Unsaved name");

  await click(button(body, "Preview Report.txt"));
  expect(body.textContent).toContain("Discard unsaved changes?");
  await click(button(body, "Keep editing"));
  expect(field<HTMLInputElement>(body, "Name").value).toBe("Unsaved name");

  await click(button(body, "Preview Report.txt"));
  await click(button(body, "Discard changes"));
  expect(button(body, report.name).getAttribute("aria-selected")).toBe("true");
});

test.each(["group", "remote"])("a %s chat opens a file with the computer faces unavailable", async (kind) => {
  groupChat = kind === "group";
  const currentBot: Bot = groupChat ? bot : { ...bot, runtime: { kind: "agui_remote", endpointUrl: "https://agent.example" } };
  const body = await show(chatPane(currentBot));
  if (groupChat) expect(body.querySelector('[role="note"]')?.textContent).toContain("Project");
  await click(button(body, "Preview Report.txt"));
  expect(body.querySelector('[role="tabpanel"] pre')?.textContent).toBe("Preview text");
  await click(button(body, "Add panel"));
  const menu = body.querySelector('[data-slot="dropdown-menu-content"]')!;
  expect(menu.textContent).toContain("Agent settings");
  expect(menu.textContent).not.toMatch(/Computer|Files/);
});

test("+ menu only lists available unopened faces and hides when all are open", async () => {
  const router = createMemoryRouter(
    [{
      path: "*",
      element: createElement(PanelHarness, {
        availableFaces: ["computer", "settings"],
        tabs: ["computer"],
        active: "computer",
      }),
    }],
    { initialEntries: ["/"] },
  );
  const body = await show(createElement(RouterProvider, { router }));
  await click(button(body, "Add panel"));
  const menu = body.querySelector('[data-slot="dropdown-menu-content"]')!;
  expect(menu.textContent).toContain("Agent settings");
  expect(menu.textContent).not.toContain("Computer");
  expect(menu.textContent).not.toContain("Files");
  expect(menu.textContent).not.toContain("Routines");

  const item = [...menu.querySelectorAll('[data-slot="dropdown-menu-item"]')].find((el) => el.textContent?.includes("Agent settings")) as HTMLElement;
  await click(item);
  expect(body.querySelector('button[aria-label="Add panel"]')).toBeNull();
});

test("closing the last face shows empty panel shortcuts and expand/close work", async () => {
  const router = createMemoryRouter([{ path: "*", element: createElement(PanelHarness, { tabs: ["computer"], active: "computer" }) }], { initialEntries: ["/"] });
  const body = await show(createElement(RouterProvider, { router }));

  await click(button(body, "Expand panel"));
  expect(button(body, "Restore panel")).toBeTruthy();

  await click(button(body, "Close Computer"));
  expect(body.textContent).toContain("Choose a panel for Assistant");
  await click(button(body, "Files"));
  expect(body.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toContain("Files");

  await click(button(body, "Close panel"));
  expect(body.querySelector('aside[aria-label="Right panel"]')).toBeNull();
});

test("Files confirms computer status before requesting the folder from a cached running computer", async () => {
  const router = createMemoryRouter([
    { path: "*", element: createElement(PanelHarness, { tabs: ["files"], active: "files" }) },
  ], { initialEntries: ["/"] });
  const body = await show(createElement(RouterProvider, { router }), { state: "running", generation: 1 });

  expect(body.querySelector('[role="status"]')?.textContent).toBe("Off");
  const requests = vi.mocked(fetch).mock.calls.map(([url]) => String(url));
  expect(requests.some((url) => url.endsWith("/sandbox/screen/status"))).toBe(true);
  expect(requests.some((url) => url.includes("/sandbox/files?"))).toBe(false);

  computerStatus = { state: "running", generation: 2 };
  await settled(() => { void client.invalidateQueries({ queryKey: computerStatusKey(botId) }); });
  expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).endsWith("/sandbox/files?path=."))).toBe(true);
  expect(body.textContent).toContain("This folder is empty.");
});

test("a remote bot's saved computer tabs and sandbox link fall back to agent settings", async () => {
  const remote: Bot = { ...bot, runtime: { kind: "agui_remote", endpointUrl: "https://agent.example" } };
  const router = createMemoryRouter([{
    path: "*",
    element: createElement(PanelHarness, {
      bot: remote, availableFaces: availablePanelFaces({ threadId: "chat", groupChat: false, remote: true }),
      tabs: ["computer", "files", "settings"], active: "computer", settingsSection: "sandbox",
    }),
  }]);
  const body = await show(createElement(RouterProvider, { router }));
  const panel = body.querySelector('aside[aria-label="Right panel"]')!;
  expect(panel.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toContain("Agent settings");
  expect(panel.textContent).not.toMatch(/Computer|Files|Sandbox|Website logins|Teach a task/);
  expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes("/sandbox/"))).toBe(false);
});

test("draft guard asks before leaving a dirty section via tab switch or close", async () => {
  const router = createMemoryRouter(
    [{
      path: "*",
      element: createElement(PanelHarness, {
        tabs: ["computer", "settings"],
        active: "settings",
        settingsSection: "general",
      }),
    }],
    { initialEntries: ["/"] },
  );
  const body = await show(createElement(RouterProvider, { router }));

  await type(field(body, "Name"), "Dirty name");
  await click(button(body, "Computer"));
  expect(body.textContent).toContain("Discard unsaved changes?");

  await click(button(body, "Keep editing"));
  expect(field<HTMLInputElement>(body, "Name").value).toBe("Dirty name");

  await click(button(body, "Computer"));
  await click(button(body, "Discard changes"));
  expect(body.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toContain("Computer");
});

test("mobile renders the right panel in a full-screen sheet with Back", async () => {
  mobileMatches = true;
  const router = createMemoryRouter([{ path: "*", element: createElement(PanelHarness, { tabs: ["settings"], active: "settings" }) }], { initialEntries: ["/"] });
  const body = await show(createElement(RouterProvider, { router }));

  const sheet = body.querySelector('[data-slot="sheet-content"]')!;
  expect(sheet).toBeTruthy();
  await click(button(sheet as HTMLElement, "Back"));
  expect(body.querySelector('[data-slot="sheet-content"]')).toBeNull();
});

test("the bot settings route opens the right panel on that section instead of a separate page", async () => {
  const frame: AppFrame = {
    bots: [bot],
    now: Date.now(),
    motionFor: () => "idle",
    chatMotionFor: () => "idle",
    onRunActivity: () => {},
    onApprovalAnswered: () => {},
    onRunCompleted: () => {},
    openSidebar: undefined,
    setOpenBotId: () => {},
    invalidateChats: () => {},
    saveBot: async () => {},
    changeBotAppearance: async () => {},
    openNewBot: () => {},
    createBot: async () => {},
    installBotTemplate: async () => {},
    openProviderSettings: () => {},
  };

  function Layout() {
    return createElement(Outlet, { context: frame });
  }
  function BotsRoute() {
    const { state } = useShellNavigation();
    return state.bots?.kind === "bot" ? createElement(BotPage, { url: state.bots }) : null;
  }
  function ChatRoute() {
    const { state } = useShellNavigation();
    return state.chat ? createElement(ChatPage, { chat: state.chat }) : null;
  }

  const router = createMemoryRouter(
    createRoutesFromElements(
      createElement(Route, { element: createElement(Layout) },
        createElement(Route, { element: createElement(BotsRoute) },
          createElement(Route, { path: paths.botSection, element: null }),
        ),
        createElement(Route, { element: createElement(ChatRoute) },
          createElement(Route, { path: paths.botChat, element: null }),
          createElement(Route, { path: paths.newChat, element: null }),
          createElement(Route, { path: paths.chat, element: null }),
        ),
      ),
    ),
    { initialEntries: [`/bots/${botId}/sandbox`] },
  );

  expect(readShellUrl(`/bots/${botId}/sandbox`, "").bots).toEqual({ kind: "bot", botId, section: "sandbox" });
  const body = await show(createElement(RouterProvider, { router }));
  await settled(() => {});
  await settled(() => {});
  expect(body.querySelector('section[aria-label="Chat"]')).toBeTruthy();
  expect(body.querySelector('aside[aria-label="Right panel"]')?.textContent).toContain("Sandbox");
  expect(body.textContent).toContain("Website logins");
});

test("the panel edge resizes the panel within the room beside the chat and keeps the width", async () => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1400);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return { width: Number.parseFloat(this.style.width) || 480 } as DOMRect;
  });
  const router = () => createMemoryRouter([{ path: "*", element: createElement(PanelHarness, {}) }], { initialEntries: ["/"] });
  let body = await show(createElement(RouterProvider, { router: router() }));
  const panel = () => body.querySelector<HTMLElement>("aside[aria-label=\"Right panel\"]")!;
  const press = (key: string) => settled(() => body.querySelector("[aria-label=\"Resize panel\"]")!
    .dispatchEvent(new window.KeyboardEvent("keydown", { key, bubbles: true })));
  await press("ArrowLeft");
  expect(panel().style.width).toBe("512px");
  await press("End");
  expect(panel().style.width).toBe("1040px");
  await press("Home");
  expect(panel().style.width).toBe("320px");
  await press("ArrowLeft");
  mounted?.unmount();
  body = await show(createElement(RouterProvider, { router: router() }));
  expect(panel().style.width).toBe("352px");
  await click(button(body, "Expand panel"));
  expect(body.querySelector("[aria-label=\"Resize panel\"]")).toBeNull();
});

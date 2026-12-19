import { button, click, field, mount, settled, type, type Mounted } from "../bots/connectors/test-dom";
import { createElement, useState } from "react";
import { QueryClient, QueryClientProvider, notifyManager } from "@tanstack/react-query";
import { createMemoryRouter, Outlet, Route, RouterProvider, createRoutesFromElements } from "react-router-dom";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ComputerPanelStatus } from "@ownbot/contracts";
import type { Bot } from "../../api/bots";
import { paths, readShellUrl } from "../../app/routes";
import type { AppFrame } from "../../app/use-app-frame";
import { useShellNavigation } from "../../app/use-shell-navigation";
import { computerStatusKey } from "../../lib/panel/computer-queries";
import { availablePanelFaces } from "../../lib/panel/side-panel-state";
import BotPage from "../../pages/bots/bot-page";
import ChatPage from "../../pages/chat/chat-page";
import { TooltipProvider } from "../ui/tooltip";
import { RightPanel, type RightPanelProps } from "./right-panel";

vi.mock("../bots/bot-avatar", () => ({ Avatar: () => createElement("span", { "data-avatar": true }) }));
vi.mock("../bots/avatar-studio", () => ({ default: () => createElement("p", null, "Studio") }));
vi.mock("../chat/chat-workspace", () => ({
  default: ({ children }: { children: React.ReactNode }) => createElement("div", { "data-testid": "chat-workspace" }, children),
}));
vi.mock("../chat/chat-pane", async () => {
  const { useSidePanelState } = await import("../../lib/panel/side-panel-state");
  return {
    default: ({
      bot,
      panelRequest,
      onSaveBot,
      onAppearanceChange,
      onAccountSettings,
    }: {
      bot: Bot;
      panelRequest?: import("../../lib/panel/side-panel-state").PanelOpenRequest | null;
      onSaveBot: AppFrame["saveBot"] extends (id: string, patch: infer P) => Promise<void> ? (patch: P) => Promise<void> : never;
      onAppearanceChange: AppFrame["changeBotAppearance"] extends (id: string, patch: infer P) => Promise<void> ? (patch: P) => Promise<void> : never;
      onAccountSettings: (section: "general" | "connections" | "secrets") => void;
    }) => {
      const panel = useSidePanelState("user-1", bot.id, false, panelRequest);
      const [section, setSection] = useState(panelRequest?.botId === bot.id ? (panelRequest.section ?? null) : null);
      return createElement(
        "div",
        { "data-testid": "chat-pane" },
        createElement("span", null, `Chat:${bot.name}`),
        createElement(RightPanel, {
          bot,
          motion: "idle",
          availableFaces: ["computer", "files", "routines", "settings"],
          open: panel.open,
          tabs: panel.tabs,
          active: panel.active,
          expanded: panel.expanded,
          onToggleExpanded: panel.toggleExpanded,
          onSelectFace: panel.selectFace,
          onOpenFace: panel.openFace,
          onCloseFace: panel.closeFace,
          onClosePanel: panel.closePanel,
          settingsSection: section,
          onSettingsSection: setSection,
          initialRoutine: panelRequest?.routine,
          onSaveBot,
          onAppearanceChange,
          onAccountSettings,
        }),
      );
    },
  };
});

notifyManager.setScheduler(queueMicrotask);
const botId = "33333333-3333-4333-8333-333333333333";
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
  activity: { running: null, lastFailure: null },
  unreadChats: 0, pendingApprovals: 0,
};

let mobileMatches = false;
let computerStatus: ComputerPanelStatus;
let mounted: Mounted | undefined;
let client: QueryClient;

beforeEach(() => {
  window.localStorage.clear();
  mobileMatches = false;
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
  const threadId = "44444444-4444-4444-8444-444444444444";
  const thread = { id: threadId, botId, title: "Main", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", archivedAt: null };
  vi.stubGlobal("fetch", vi.fn(async (url: RequestInfo | URL) => {
    const text = String(url);
    if (text.endsWith("/api/me")) return {
      ok: true, status: 200, json: async () => ({ user: { id: "11111111-1111-4111-8111-111111111111", email: "owner@example.com", name: null, role: "owner" } }),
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
  mounted = await mount(createElement(QueryClientProvider, { client }, createElement(TooltipProvider, null, element)));
  return document.body;
}

function PanelHarness(props: Partial<RightPanelProps>) {
  const [tabs, setTabs] = useState<RightPanelProps["tabs"]>(props.tabs ?? ["computer"]);
  const [active, setActive] = useState<RightPanelProps["active"]>(props.active ?? "computer");
  const [open, setOpen] = useState(props.open ?? true);
  const [expanded, setExpanded] = useState(false);
  const [section, setSection] = useState<RightPanelProps["settingsSection"]>(props.settingsSection ?? null);

  return createElement(RightPanel, {
    ...props,
    bot: props.bot ?? bot,
    motion: "idle",
    availableFaces: props.availableFaces ?? ["computer", "files", "routines", "settings"],
    open,
    tabs,
    active,
    expanded,
    onToggleExpanded: () => setExpanded((value) => !value),
    onSelectFace: (face) => setActive(face),
    onOpenFace: (face) => {
      setTabs((prev) => (prev.includes(face) ? prev : [...prev, face]));
      setActive(face);
      setOpen(true);
    },
    onCloseFace: (face) => {
      setTabs((prev) => {
        const next = prev.filter((item) => item !== face);
        if (active === face) setActive(next[0] ?? null);
        return next;
      });
    },
    onClosePanel: () => setOpen(false),
    settingsSection: section,
    onSettingsSection: setSection,
    onSaveBot: async () => {},
    onAppearanceChange: async () => {},
    onAccountSettings: () => {},
  });
}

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
  expect(body.querySelector('[data-testid="chat-pane"]')).toBeTruthy();
  expect(body.querySelector('aside[aria-label="Right panel"]')?.textContent).toContain("Sandbox");
  expect(body.textContent).toContain("Website logins");
});

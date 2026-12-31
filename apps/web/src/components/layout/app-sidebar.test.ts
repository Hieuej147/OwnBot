import { queryKeys } from "@ownbot/client-core";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider, notifyManager } from "@tanstack/react-query";
import { createElement } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { mount, click, settled, type Mounted } from "../bots/connectors/test-dom.ts";
import type { Bot } from "../../lib/bots/types.ts";
import { TooltipProvider } from "../ui/tooltip.tsx";
import AppSidebar from "./app-sidebar.tsx";

vi.mock("../bots/bot-avatar", () => ({ Avatar: () => createElement("span", { "data-avatar": true }) }));
vi.mock("../../lib/theme/use-theme", () => ({ useTheme: () => ({ theme: "light", toggleTheme: vi.fn() }) }));
notifyManager.setScheduler(queueMicrotask);

const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const bot = (n: number, name: string, extra: Partial<Bot> = {}): Bot => ({ id: id(n), name, description: "", instructions: "", modelId: null, thinkingLevel: null, reasoningDisplay: "on", runtime: { kind: "cli", provider: null }, color: "#000000", avatar: null, pinned: false, lastActivityAt: null, lastMessagePreview: null, activity: { running: null, lastFailure: null, chats: [] }, unreadChats: 0, pendingApprovals: 0, ...extra });
const bots = [bot(1, "Research", { lastActivityAt: "2026-11-12T00:00:00.000Z", lastMessagePreview: "Found three papers" }), bot(2, "Writer", { pendingApprovals: 2 })];
const group = { id: id(7), name: "Launch", members: [{ botId: id(1), name: "Research", addedAt: "2026-11-01T00:00:00.000Z" }], instructions: "", leadBotId: null, archivedAt: null, createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-12T00:00:00.000Z" };
const requested: string[] = [];
const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
  const url = new URL(String(input), "http://localhost");
  requested.push(url.pathname + url.search);
  if (url.pathname !== "/api/channels") return { ok: false, status: 404, json: async () => ({ error: "not_found" }) } as Response;
  return { ok: true, status: 200, json: async () => ({ channels: [group], nextCursor: null }) } as Response;
});
let mounted: Mounted | undefined;
let client: QueryClient;
beforeEach(() => {
  requested.length = 0;
  // The + menu (Base UI) needs these browser globals from the test window.
  for (const key of ["Node", "NodeFilter", "Element", "Event", "CustomEvent", "MutationObserver", "HTMLInputElement", "KeyboardEvent", "PointerEvent"] as const) if (key in window) vi.stubGlobal(key, window[key as keyof Window]);
  vi.stubGlobal("getComputedStyle", window.getComputedStyle.bind(window));
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0));
  vi.stubGlobal("cancelAnimationFrame", clearTimeout);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => { mounted?.unmount(); mounted = undefined; client?.clear(); vi.unstubAllGlobals(); });

async function show(active: { botId?: string; channelId?: string } = {}) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const calls = { newBot: 0, newGroup: 0 };
  const props = {
    bots, botsLoading: false, activeBotId: active.botId ?? null, activeChannelId: active.channelId, homeHref: "/",
    botHref: (botId: string) => `/b/${botId}`, groupHref: (channelId: string) => `/groups/${channelId}`, groupsHref: "/groups", now: Date.parse("2026-11-12T01:00:00.000Z"),
    motionOf: () => "idle" as const, wigglingBotIds: new Set<string>(), onNewBot: () => { calls.newBot += 1; }, onNewGroup: () => { calls.newGroup += 1; },
    canManage: true, onOpenSearchResult: () => {}, onNavigate: () => {}, footer: null,
  };
  mounted = await mount(createElement(QueryClientProvider, { client }, createElement(TooltipProvider, null, createElement(MemoryRouter, null, createElement(AppSidebar, props)))));
  await settled(() => {});
  return { root: mounted.container, calls };
}
const rows = (root: HTMLElement, list: string) => [...root.querySelectorAll(`nav[aria-label="${list}"] a`)].map((link) => ({ href: link.getAttribute("href"), text: link.textContent, current: link.getAttribute("aria-current") }));

test("lists the bots, each opening its main chat, and marks the open one; no chat rows", async () => {
  const { root } = await show({ botId: id(2) });
  expect(rows(root, "Bots")).toEqual([
    { href: `/b/${id(1)}`, text: "Research1hFound three papers", current: null },
    { href: `/b/${id(2)}`, text: "WriterChoose a provider2", current: "page" },
  ]);
  expect(root.querySelector('nav[aria-label="Chat list"]')).toBeNull();
  expect(requested).toEqual(["/api/channels"]);
});

test("lists the groups with their members and marks the open group", async () => {
  const { root } = await show({ channelId: id(7) });
  expect(rows(root, "Groups")).toEqual([{ href: "/groups", text: "All", current: null }, { href: `/groups/${id(7)}`, text: "Launch1hResearch", current: "page" }]);
});

test("the + menu at the top makes a bot or a group", async () => {
  const { root, calls } = await show();
  await click(root.querySelector<HTMLElement>('button[aria-label="New bot or group"]')!);
  const item = (name: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((node) => node.textContent === name)!;
  await click(item("New group"));
  expect(calls).toEqual({ newBot: 0, newGroup: 1 });
  await click(root.querySelector<HTMLElement>('button[aria-label="New bot or group"]')!);
  await click(item("New bot"));
  expect(calls).toEqual({ newBot: 1, newGroup: 1 });
});

test.each(["providers", "single_user"])("account menu sign-out visibility in %s mode", async (mode) => {
  // Imported here: loading the menu before the browser globals are stubbed breaks Base UI menus.
  const { default: UserMenu } = await import("./user-menu.tsx");
  client = new QueryClient();
  client.setQueryData(queryKeys.authConfig, { mode, providers: [] });
  mounted = await mount(createElement(QueryClientProvider, { client }, createElement(UserMenu, {
    label: "Member", isAdmin: false, onSettings: vi.fn(), onAdmin: vi.fn(),
  })));
  await click(mounted.container.querySelector<HTMLElement>('button[aria-label="Account menu"]')!);
  const items = [...document.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent);
  expect(items).toEqual(mode === "providers" ? ["Settings", "Dark theme", "Sign out"] : ["Settings", "Dark theme"]);
});

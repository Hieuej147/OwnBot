import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider, notifyManager } from "@tanstack/react-query";
import { createElement } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { mount, click, settled, type Mounted } from "../bots/connectors/test-dom.ts";
import type { Bot } from "../../lib/bots/types.ts";
import { TooltipProvider } from "../ui/tooltip.tsx";
import ChatTabs from "./chat-tabs.tsx";

notifyManager.setScheduler(queueMicrotask);

const bot: Bot = { id: "b1", name: "Research", description: "", instructions: "", modelId: null, thinkingLevel: null, reasoningDisplay: "on", runtime: { kind: "cli", provider: null }, color: "#000000", avatar: null, pinned: false, lastActivityAt: null, lastMessagePreview: null, activity: { running: null, lastFailure: null, chats: [] }, unreadChats: 0, pendingApprovals: 0 };
const thread = (id: string, title: string | null) => ({ id, botId: "b1", title, createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-12T00:00:00.000Z", archivedAt: null });
let chats = [thread("inbox", null), thread("t1", "Plan"), thread("t2", "Notes")];
const requested: string[] = [];
const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input), "http://localhost");
  requested.push(`${init?.method ?? "GET"} ${url.pathname}`);
  const body = url.pathname === "/api/bots/b1/threads/inbox" ? { thread: chats[0] } : url.pathname === "/api/bots/b1/threads" ? { threads: chats } : null;
  return (body ? { ok: true, status: 200, json: async () => body } : { ok: false, status: 404, json: async () => ({ error: "not_found" }) }) as Response;
});
let mounted: Mounted | undefined;
let client: QueryClient;
let where = "";
const values = new Map<string, string>();
const brought: string[] = [];
beforeEach(() => {
  requested.length = 0; brought.length = 0; values.clear(); where = "";
  chats = [thread("inbox", null), thread("t1", "Plan"), thread("t2", "Notes")];
  vi.stubGlobal("fetch", fetchMock);
  // jsdom has no layout, so it does not implement this.
  Element.prototype.scrollIntoView = function (this: Element) { brought.push(this.textContent ?? ""); };
  vi.stubGlobal("localStorage", { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); } });
});
afterEach(() => { mounted?.unmount(); mounted = undefined; client?.clear(); vi.unstubAllGlobals(); });

function Probe() { where = useLocation().pathname; return null; }

async function show(path: string) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const page = (active: string | undefined) => createElement("div", null, createElement(ChatTabs, { bot, activeThreadId: active, now: Date.parse("2026-11-12T01:00:00.000Z"), chatMotion: () => "idle" as const }), createElement(Probe));
  mounted = await mount(createElement(QueryClientProvider, { client }, createElement(TooltipProvider, null,
    createElement(MemoryRouter, { initialEntries: [path] }, createElement(Routes, null,
      createElement(Route, { path: "/c/new", element: page(undefined) }),
      createElement(Route, { path: "/c/:id", element: createElement(Active) }),
      createElement(Route, { path: "*", element: createElement(Probe) }),
    )))));
  await settled(() => {});
  await settled(() => {});
  return mounted.container;

  function Active() { const id = useLocation().pathname.slice(3); return page(id); }
}
const tabs = (root: HTMLElement) => [...root.querySelectorAll('nav[aria-label="Chats with Research"] a')].map((link) => `${link.textContent}${link.getAttribute("aria-current") ? "*" : ""}`);

test("the main chat is the first tab and has no close button; an opened chat gets a tab that is kept on this device", async () => {
  const root = await show("/c/inbox");
  expect(tabs(root)).toEqual(["Main*", ""]);
  expect(root.querySelector('button[aria-label^="Close Main"]')).toBeNull();
  mounted!.unmount();
  const again = await show("/c/t1");
  expect(tabs(again)).toEqual(["Main", "Plan*", ""]);
  expect(JSON.parse(values.get("ownbot:thread-tabs:v1")!)).toEqual({ b1: ["t1"] });
  expect(requested).toContain("POST /api/bots/b1/threads/inbox");
});

test("closing the open tab keeps the chat and shows the tab next to it, then the main chat", async () => {
  values.set("ownbot:thread-tabs:v1", JSON.stringify({ b1: ["t1", "t2"] }));
  const root = await show("/c/t1");
  expect(tabs(root)).toEqual(["Main", "Plan*", "Notes", ""]);
  await click(root.querySelector<HTMLElement>('button[aria-label="Close Plan"]')!);
  expect(where).toBe("/c/t2");
  expect(JSON.parse(values.get("ownbot:thread-tabs:v1")!)).toEqual({ b1: ["t2"] });
  expect(requested.some((call) => call.startsWith("DELETE"))).toBe(false);
});

test("a chat that left the list loses its tab, and a new chat shows as a draft tab", async () => {
  values.set("ownbot:thread-tabs:v1", JSON.stringify({ b1: ["t1", "gone"] }));
  const root = await show("/c/new");
  expect(tabs(root)).toEqual(["Main", "Plan", ""]);
  expect(root.textContent).toContain("New chat");
  await click(root.querySelector<HTMLElement>('button[aria-label="Close New chat"]')!);
  expect(where).toBe("/c/t1");
});

test("many tabs scroll on their own: new chat and all chats stay in place, and the open tab is brought into view", async () => {
  const ids = Array.from({ length: 12 }, (_, i) => `many${i}`);
  chats = [thread("inbox", null), ...ids.map((id) => thread(id, `Chat ${id}`))];
  values.set("ownbot:thread-tabs:v1", JSON.stringify({ b1: ids }));
  const root = await show("/c/many11");
  const scroller = root.querySelector("nav .overflow-x-auto")!;
  expect(scroller.querySelectorAll("a")).toHaveLength(13);
  for (const label of ["New chat", "All chats with Research"]) {
    const control = root.querySelector(`[aria-label="${label}"]`)!;
    expect(control).not.toBeNull();
    expect(scroller.contains(control), label).toBe(false);
  }
  expect(brought.at(-1)).toBe("Chat many11");
});

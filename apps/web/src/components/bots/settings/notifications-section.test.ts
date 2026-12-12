import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider, notifyManager } from "@tanstack/react-query";
import { createElement } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { mount, button, click, type Mounted } from "../connectors/test-dom.ts";
import NotificationsSection from "./notifications-section.tsx";
const id = "22222222-2222-4222-8222-222222222222";
const botId = "33333333-3333-4333-8333-333333333333";
const threadId = "44444444-4444-4444-8444-444444444444";
let mounted: Mounted | undefined; let read: boolean; let client: QueryClient;
notifyManager.setScheduler(queueMicrotask);
const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  if (init?.method === "PATCH") { read = JSON.parse(String(init.body)).read; return { ok: true, status: 204 } as Response; }
  const health = { ready: true, workers: 2, queued: 1, unpublished: 0, pendingDeliveries: 1, uncertainDeliveries: 1 };
  return { ok: true, status: 200, json: async () => String(input).endsWith("/worker-status") ? health : { notifications: [{ id, botId, threadId, runId: id, outcome: "completed", title: "Morning: completed", read, externalSkipped: 1, createdAt: "2026-11-08T12:00:00.000Z" }], nextCursor: null, unread: read ? 0 : 1 } } as Response;
});
beforeEach(() => { read = false; vi.stubGlobal("fetch", fetchMock); });
afterEach(() => { mounted?.unmount(); mounted = undefined; client?.clear(); fetchMock.mockClear(); vi.unstubAllGlobals(); });
test("notifications show worker health, owned queue counts, unavailable external targets and run links", async () => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  mounted = await mount(createElement(QueryClientProvider, { client }, createElement(MemoryRouter, null, createElement(NotificationsSection, { botId }))));
  expect(mounted.container.textContent).toContain("Worker online"); expect(mounted.container.textContent).toContain("Queued runs: 1");
  expect(mounted.container.textContent).toContain("1 unread"); expect(mounted.container.textContent).toContain("external destinations unavailable");
  expect(mounted.container.querySelector("a")?.getAttribute("href")).toBe(`/c/${threadId}`);
  await click(button(mounted.container, "Mark read")); expect(mounted.container.textContent).toContain("0 unread");
  await click(button(mounted.container, "Mark unread")); expect(mounted.container.textContent).toContain("1 unread");
});

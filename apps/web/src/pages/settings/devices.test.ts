import { afterEach, expect, test, vi } from "vitest";
import { createElement } from "react";
import { QueryClient, QueryClientProvider, notifyManager } from "@tanstack/react-query";
import { button, click, field, mount, settled, type } from "../../components/bots/connectors/test-dom";
import DevicesPage from "./devices";

vi.mock("../../app/use-page-sidebar", () => ({ usePageSidebar: () => ({}) }));
notifyManager.setScheduler(queueMicrotask);

afterEach(() => vi.unstubAllGlobals());

test("a member creates, copies, dismisses and revokes a device without caching the key", async () => {
  const user = { id: "11111111-1111-4111-8111-111111111111", email: "member@example.test", name: null, role: "member" };
  const device = { id: "22222222-2222-4222-8222-222222222222", userId: user.id, kind: "device", name: "Test phone",
    createdAt: "2026-01-01T12:00:00.000Z", lastUsedAt: "2026-01-02T12:00:00.000Z", expiresAt: "2099-12-31T00:00:00.000Z" };
  const fixture = `obd_${"x".repeat(43)}`;
  const computer = { id: "33333333-3333-4333-8333-333333333333", name: "Test desktop", platform: "linux",
    appVersion: "0.1.0", lastConnectedAt: "2026-01-02T13:00:00.000Z", connected: true };
  const offline = { ...computer, id: "44444444-4444-4444-8444-444444444444", name: "Offline desktop", connected: false };
  let computers = [computer, offline];
  let listed = false;
  let revocations = 0;
  let copied = false;
  for (const key of ["NodeFilter", "Event", "CustomEvent", "MutationObserver", "HTMLInputElement", "KeyboardEvent"] as const) {
    if (key in window) vi.stubGlobal(key, window[key]);
  }
  vi.stubGlobal("getComputedStyle", window.getComputedStyle.bind(window));
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0));
  vi.stubGlobal("cancelAnimationFrame", clearTimeout);
  vi.stubGlobal("navigator", { clipboard: { writeText: async (value: string) => { copied = value === fixture; } } });
  const fake = (body: unknown, status = 200) => ({ ok: true, status, json: async () => body });
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    switch (`${init?.method ?? "GET"} ${url}`) {
      case "GET /api/me": return fake({ user, timezone: "UTC" });
      case "GET /api/auth-config": return fake({ mode: "providers", providers: [{ id: "google", name: "Google" }] });
      case "GET /api/me/computers": return fake({ computers });
      case `DELETE /api/me/computers/${computer.id}`:
        computers = [offline];
        return fake(null, 204);
      case "GET /api/me/devices": return fake({ sessions: listed ? [device] : [] });
      case "POST /api/me/devices":
        expect(JSON.parse(String(init?.body))).toEqual({ name: device.name });
        expect(init?.cache).toBe("no-store");
        listed = true;
        return fake({ ...device, key: fixture }, 201);
      case `DELETE /api/me/devices/${device.id}`:
        listed = false;
        revocations++;
        return fake(null, 204);
      default: throw new Error("Unexpected device settings request");
    }
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const mounted = await mount(createElement(QueryClientProvider, { client }, createElement(DevicesPage)));
  const page = mounted.container;
  try {
    await type(field(page, "Device name"), device.name);
    const form = page.querySelector("form")!;
    await settled(() => form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })));
    const shownKey = page.querySelector<HTMLInputElement>('input[aria-label="New device key"]');
    expect(shownKey?.value === fixture).toBe(true);
    expect(JSON.stringify(client.getQueryCache().getAll().map(({ state }) => state.data)).includes(fixture)).toBe(false);
    expect(client.getMutationCache().getAll()).toHaveLength(0);
    await click(button(page, "Copy key"));
    expect(copied).toBe(true);
    await click(button(page, "Done"));
    expect(page.querySelector('input[aria-label="New device key"]')).toBeNull();
    expect([...page.querySelectorAll<HTMLTimeElement>('ul[aria-label="Active devices"] time')].map(({ dateTime }) => dateTime)).toEqual([device.createdAt, device.lastUsedAt]);
    await click(button(page, "Revoke Test phone"));
    expect(revocations).toBe(0);
    await click(button(document.body, "Cancel"));
    expect(revocations).toBe(0);
    await click(button(page, "Revoke Test phone"));
    await click(button(document.body, "Revoke device"));
    expect(revocations).toBe(1);
    expect(page.textContent).toContain("No active devices.");
    const computerList = page.querySelector('ul[aria-label="Your computers"]')!;
    expect(computerList.textContent).toContain("linux · 0.1.0 · Connected");
    expect(computerList.textContent).toContain("linux · 0.1.0 · Offline");
    await click(button(page, "Remove Test desktop"));
    await click(button(document.body, "Remove computer"));
    expect(computerList.textContent).not.toContain("Test desktop");
    expect(computerList.textContent).toContain("Offline desktop");
  } finally {
    mounted.unmount();
    client.clear();
  }
});

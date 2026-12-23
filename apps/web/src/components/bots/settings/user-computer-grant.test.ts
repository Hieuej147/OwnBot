import { QueryClient, QueryClientProvider, notifyManager } from "@tanstack/react-query";
import { createElement } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { click, mount } from "../connectors/test-dom";
import UserComputerGrant from "./user-computer-grant";

notifyManager.setScheduler(queueMicrotask);
afterEach(() => vi.unstubAllGlobals());

test("the computer grant switch saves the current user's choice for this bot", async () => {
  const user = { id: "11111111-1111-4111-8111-111111111111", email: "member@example.test", role: "member", name: null };
  const botId = "22222222-2222-4222-8222-222222222222";
  const path = `/api/bots/${botId}/user-computer-grant`;
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    let result: unknown;
    if (url === "/api/me") result = { user, timezone: "UTC" };
    else if (url === path) result = { enabled: init?.method === "PUT" };
    else throw new Error("Unexpected request");
    return { ok: true, status: 200, json: async () => result };
  });
  vi.stubGlobal("fetch", fetchMock);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const mounted = await mount(createElement(QueryClientProvider, { client }, createElement(UserComputerGrant, { botId })));
  try {
    const control = mounted.container.querySelector<HTMLInputElement>('input[aria-label="Can use my computer"]')!;
    expect(control.checked).toBe(false);
    await click(control);
    expect(fetchMock).toHaveBeenCalledWith(path, expect.objectContaining({ method: "PUT", body: '{"enabled":true}' }));
    expect(control.checked).toBe(true);
  } finally {
    mounted.unmount();
    client.clear();
  }
});

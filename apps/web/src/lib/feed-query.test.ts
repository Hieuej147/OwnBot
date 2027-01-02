import { environmentManager, focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";
import { ChangeFeedReady } from "./feed-query";
import { useTask } from "./tasks/queries";
import { useSecretRequests } from "./governance/vault-queries";
import { useInvitations } from "./people/queries";
import { useUserComputers } from "./auth/user-computers";

const { readTask } = vi.hoisted(() => ({ readTask: vi.fn(async () => ({})) }));
vi.mock("../api/tasks", () => ({ readTask }));
const { getSecretRequests, listInvitations, listUserComputers } = vi.hoisted(() => ({
  getSecretRequests: vi.fn(async () => []),
  listInvitations: vi.fn(async () => [{ id: "invitation" }]),
  listUserComputers: vi.fn(async () => []),
}));
vi.mock("../api/vault", () => ({ getSecretRequests }));
vi.mock("./people/management", () => ({ listInvitations, revokeInvitation: vi.fn() }));
vi.mock("../api/user-computers", () => ({ listUserComputers, removeUserComputer: vi.fn() }));

test.each([0, 0.5, 1])("task detail polls only while the feed is down and the tab is visible (sample %s)", async (sample) => {
  vi.useFakeTimers();
  environmentManager.setIsServer(() => false);
  const random = vi.spyOn(Math, "random").mockReturnValue(sample);
  const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true });
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.window.document);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  const client = new QueryClient();
  function Screen() {
    useTask("task");
    return null;
  }
  const render = (ready: boolean) => act(async () => root.render(createElement(QueryClientProvider, { client },
    createElement(ChangeFeedReady, { value: ready }, createElement(Screen)))));
  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const interval = 45_000 + 30_000 * sample;
  try {
    readTask.mockClear();
    await render(true);
    expect(readTask).toHaveBeenCalledOnce();
    await advance(120_000);
    expect(readTask).toHaveBeenCalledOnce();
    await render(false);
    await advance(interval - 1);
    expect(readTask).toHaveBeenCalledOnce();
    await advance(1);
    expect(readTask).toHaveBeenCalledTimes(2);
    await advance(interval);
    expect(readTask).toHaveBeenCalledTimes(3);
    focusManager.setFocused(false);
    await advance(interval * 2);
    expect(readTask).toHaveBeenCalledTimes(3);
  } finally {
    await act(async () => root.unmount());
    client.clear();
    focusManager.setFocused(undefined);
    environmentManager.setIsServer(() => typeof window === "undefined");
    random.mockRestore();
    dom.window.close();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

test("vault requests, invitations and user computers poll only during a foreground outage", async () => {
  vi.useFakeTimers();
  environmentManager.setIsServer(() => false);
  const random = vi.spyOn(Math, "random").mockReturnValue(0.5);
  const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true });
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.window.document);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  const client = new QueryClient();
  function Screen() {
    useSecretRequests();
    useInvitations();
    useUserComputers("user");
    return null;
  }
  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const render = (ready: boolean) => act(async () => root.render(createElement(QueryClientProvider, { client },
    createElement(ChangeFeedReady, { value: ready }, createElement(Screen)))));
  const reads = [getSecretRequests, listInvitations, listUserComputers];
  try {
    for (const read of reads) read.mockClear();
    await render(true);
    await advance(60_000);
    for (const read of reads) expect(read).toHaveBeenCalledOnce();
    await render(false);
    await advance(59_999);
    for (const read of reads) expect(read).toHaveBeenCalledOnce();
    await advance(1);
    for (const read of reads) expect(read).toHaveBeenCalledTimes(2);
    focusManager.setFocused(false);
    await advance(60_000);
    for (const read of reads) expect(read).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
    client.clear();
    focusManager.setFocused(undefined);
    environmentManager.setIsServer(() => typeof window === "undefined");
    random.mockRestore();
    dom.window.close();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

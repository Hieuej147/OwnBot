import { environmentManager, focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";
import { ChangeFeedReady } from "./feed-query";
import { useTask } from "./tasks/queries";
import { useSecretRequests } from "./governance/vault-queries";
import { useInvitations } from "./people/queries";

const { readTask } = vi.hoisted(() => ({ readTask: vi.fn(async () => ({})) }));
vi.mock("../api/tasks", () => ({ readTask }));
const { getSecretRequests, listInvitations } = vi.hoisted(() => ({
  getSecretRequests: vi.fn(async () => []),
  listInvitations: vi.fn(async () => [{ id: "invitation" }]),
}));
vi.mock("../api/vault", () => ({ getSecretRequests }));
vi.mock("./people/management", () => ({ listInvitations, revokeInvitation: vi.fn() }));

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

test("vault requests and invitations keep polling only in the foreground", async () => {
  vi.useFakeTimers();
  environmentManager.setIsServer(() => false);
  const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true });
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.window.document);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  const client = new QueryClient();
  function Screen() {
    useSecretRequests();
    useInvitations();
    return null;
  }
  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  try {
    await act(async () => root.render(createElement(QueryClientProvider, { client }, createElement(Screen))));
    await advance(5_000);
    expect(getSecretRequests).toHaveBeenCalledTimes(2);
    expect(listInvitations).toHaveBeenCalledTimes(2);
    focusManager.setFocused(false);
    await advance(60_000);
    expect(getSecretRequests).toHaveBeenCalledTimes(2);
    expect(listInvitations).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
    client.clear();
    focusManager.setFocused(undefined);
    environmentManager.setIsServer(() => typeof window === "undefined");
    dom.window.close();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

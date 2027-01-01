import { useRecentBotActivity } from "./recent-activity";
import type { BotRunActivity } from "@ownbot/contracts";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";

test("recent flags expire without refetching and repeated snapshots do not renew the same failure", async () => {
  vi.useFakeTimers();
  const dom = new JSDOM("<!doctype html><body></body>");
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.window.document);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  const started = Date.now();
  const completedAt = new Date(started - 20_000).toISOString();
  const activity: BotRunActivity = { running: null, lastFailure: "failed", chats: [
    { threadId: "a", runId: "a", run: null, waiting: false, failure: "failed", completedAt: null },
    { threadId: "b", runId: "b", run: null, waiting: true, failure: null, completedAt },
  ] };
  let actual: BotRunActivity | undefined;
  function Harness({ receivedAt }: { receivedAt: number }) {
    actual = useRecentBotActivity([{ activity }], receivedAt)?.[0]?.activity;
    return null;
  }
  try {
    await act(async () => root.render(createElement(Harness, { receivedAt: started })));
    expect(actual).toMatchObject({ lastFailure: "failed", chats: [{ failure: "failed" }, { completedAt }] });
    await act(async () => vi.advanceTimersByTime(39_999));
    expect(actual?.chats[1]?.completedAt).toBe(completedAt);
    await act(async () => vi.advanceTimersByTime(1));
    expect(actual?.chats[1]).toMatchObject({ completedAt: null, waiting: true });
    await act(async () => root.render(createElement(Harness, { receivedAt: Date.now() })));
    await act(async () => vi.advanceTimersByTime(19_999));
    expect(actual?.chats[0]?.failure).toBe("failed");
    await act(async () => vi.advanceTimersByTime(1));
    expect(actual).toMatchObject({ lastFailure: null, chats: [{ failure: null }, { completedAt: null, waiting: true }] });
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

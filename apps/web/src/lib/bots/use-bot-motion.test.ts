import { JSDOM } from "jsdom";
import { act, createElement, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";
import { ONE_SHOT_MS } from "../avatar/avatar-motion";
import { useBotMotion } from "./use-bot-motion";

test("reads background activity and gives the open chat priority for its bot", async () => {
  const dom = new JSDOM("<!doctype html><body></body>");
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.window.document);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));

  const bot = { id: "bot", lastActivityAt: null, pendingApprovals: 0 };
  const routine = { ...bot, activity: { running: "routine", lastFailure: null } } as const;
  const sender = { ...bot, id: "sender", activity: { running: "handoff", lastFailure: null } } as const;
  const failed = { ...bot, activity: { running: null, lastFailure: "rate-limit" } } as const;
  const waiting = { ...failed, pendingApprovals: 1 };
  const working = { ...bot, activity: { running: "working", lastFailure: null } } as const;
  const bots = [routine, sender];
  let latest!: ReturnType<typeof useBotMotion>;
  function Harness({ roster = bots }: { roster?: readonly { id: string; pendingApprovals: number }[] }) {
    const motion = useBotMotion(roster);
    useEffect(() => { latest = motion; });
    return null;
  }

  try {
    await act(async () => root.render(createElement(Harness)));
    const now = Date.now();
    expect(latest.motionFor(routine, now)).toBe("routine");
    expect(latest.motionFor(sender, now)).toBe("handoff");
    expect(latest.motionFor(working, now)).toBe("working");
    expect(latest.motionFor({ ...working, pendingApprovals: 1 }, now)).toBe("waiting");
    expect(latest.motionFor(failed, now)).toBe("rate-limited");
    expect(latest.motionFor(waiting, now)).toBe("waiting");

    await act(async () => latest.onRunActivity(bot.id, { phase: "thinking", failure: null, waitingApproval: false }));
    expect(latest.motionFor(routine, now)).toBe("thinking");
    expect(latest.motionFor(sender, now)).toBe("handoff");
    expect(latest.motionFor({ ...routine, pendingApprovals: 1 }, now)).toBe("waiting");

    await act(async () => latest.onRunActivity(bot.id, { phase: "idle", failure: "timeout", waitingApproval: false }));
    expect(latest.motionFor(routine, now)).toBe("failed");

    await act(async () => latest.onRunActivity(bot.id, { phase: "idle", failure: null, waitingApproval: false }));
    expect(latest.motionFor(routine, now)).toBe("routine");

    const twoPending = { ...routine, pendingApprovals: 2 };
    await act(async () => root.render(createElement(Harness, { roster: [twoPending, sender] })));
    await act(async () => latest.onApprovalAnswered(bot.id));
    expect(latest.motionFor(twoPending, now)).toBe("waiting");

    const onePending = { ...routine, pendingApprovals: 1 };
    await act(async () => root.render(createElement(Harness, { roster: [onePending, sender] })));
    await act(async () => latest.onApprovalAnswered(bot.id));
    expect(latest.motionFor(onePending, now)).toBe("routine");
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    vi.unstubAllGlobals();
  }
});

test("only the new bot plays Hatch for the full welcome-run overlap", async () => {
  const dom = new JSDOM("<!doctype html><body></body>");
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.window.document);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  const root = createRoot(document.createElement("div"));
  const bot = { id: "new", lastActivityAt: null, pendingApprovals: 0, activity: { running: "working", lastFailure: null } } as const;
  const other = { ...bot, id: "other" };
  const bots = [bot, other];
  let latest!: ReturnType<typeof useBotMotion>;
  function Harness() {
    latest = useBotMotion(bots);
    return null;
  }

  try {
    await act(async () => root.render(createElement(Harness)));
    await act(async () => latest.onBotCreated(bot.id));
    expect(latest.motionFor(bot, Date.now())).toBe("hatch");
    expect(latest.motionFor(other, Date.now())).toBe("working");

    await act(async () => {
      vi.advanceTimersByTime(400);
      latest.onRunActivity(bot.id, { phase: "thinking", failure: null, waitingApproval: false });
    });
    expect(latest.motionFor(bot, Date.now())).toBe("hatch");
    await act(async () => {
      vi.advanceTimersByTime(ONE_SHOT_MS.hatch - 401);
      latest.onRunActivity(bot.id, { phase: "streaming", failure: null, waitingApproval: false });
    });
    expect(latest.motionFor(bot, Date.now())).toBe("hatch");
    await act(async () => { vi.advanceTimersByTime(1); });
    expect(latest.motionFor(bot, Date.now())).toBe("working");
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
    dom.window.close();
    vi.unstubAllGlobals();
  }
});

import { JSDOM } from "jsdom";
import { act, createElement, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ONE_SHOT_MS, type RunMotionState } from "@ownbot/client-core";
import type { BotRunActivity, ThreadRunActivity } from "@ownbot/contracts";
import { useBotMotion } from "./use-bot-motion";

const THREAD = "00000000-0000-4000-8000-000000000001";
const OTHER = "00000000-0000-4000-8000-000000000002";
const idleRun = { queued: false, retry: false, hasParts: false, handoff: false };

function chat(threadId: string, patch: Partial<ThreadRunActivity> = {}): ThreadRunActivity {
  return { threadId, runId: `${threadId.slice(0, -1)}9`, run: null, waiting: false, failure: null, completedAt: null, ...patch };
}
function activity(...chats: ThreadRunActivity[]): BotRunActivity {
  return { running: null, lastFailure: null, chats };
}
const live = (run: RunMotionState | undefined, patch = {}) => ({ threadId: THREAD, run, failure: undefined, waitingApproval: false, ...patch });

let root: ReturnType<typeof createRoot>;
let dom: JSDOM;
beforeEach(() => {
  dom = new JSDOM("<!doctype html><body></body>");
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.window.document);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.createElement("div"));
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  dom.window.close();
  vi.unstubAllGlobals();
});

type Roster = Parameters<typeof useBotMotion>[0];
let latest!: ReturnType<typeof useBotMotion>;
function Harness({ roster }: { roster: Roster }) {
  const motion = useBotMotion(roster);
  useEffect(() => { latest = motion; });
  return null;
}

test("reads polled chats and gives the open chat priority for its own thread", async () => {
  const bot = { id: "bot", lastActivityAt: null, pendingApprovals: 0 };
  const routine = { ...bot, activity: activity(chat(OTHER, { run: { ...idleRun, source: "routine" } })) };
  const sender = { ...bot, id: "sender", activity: activity(chat(OTHER, { run: { ...idleRun, hasParts: true, handoff: true } })) };
  const failed = { ...bot, activity: activity(chat(OTHER, { failure: "rate-limit" })) };
  const queued = { ...bot, activity: activity(chat(OTHER, { run: { ...idleRun, queued: true } })) };
  const working = { ...bot, activity: activity(chat(OTHER, { run: { ...idleRun, hasParts: true } })) };
  await act(async () => root.render(createElement(Harness, { roster: [routine, sender] })));
  const now = Date.now();
  expect(latest.motionFor(routine, now)).toBe("routine");
  expect(latest.motionFor(sender, now)).toBe("handoff");
  expect(latest.motionFor(queued, now)).toBe("waiting");
  expect(latest.motionFor(working, now)).toBe("working");
  expect(latest.motionFor({ ...working, pendingApprovals: 1 }, now)).toBe("waiting");
  expect(latest.motionFor(failed, now)).toBe("rate-limited");

  // The open chat's live run comes before the polled runs of the bot's other chats.
  await act(async () => latest.onRunActivity(bot.id, live({ hasParts: false })));
  expect(latest.motionFor(routine, now)).toBe("thinking");
  expect(latest.motionFor(sender, now)).toBe("handoff");
  expect(latest.motionFor({ ...routine, pendingApprovals: 1 }, now)).toBe("waiting");
  expect(latest.chatMotionFor(routine, THREAD)).toBe("thinking");
  expect(latest.chatMotionFor(routine, OTHER)).toBe("routine");

  await act(async () => latest.onRunActivity(bot.id, live({ hasParts: false, retry: true })));
  expect(latest.motionFor(routine, now)).toBe("rate-limited");

  // A failed open chat shows Failed on its own row; the bot plays the run still going elsewhere.
  await act(async () => latest.onRunActivity(bot.id, live(undefined, { failure: "failed" })));
  expect(latest.chatMotionFor(routine, THREAD)).toBe("failed");
  expect(latest.motionFor(routine, now)).toBe("routine");
  expect(latest.motionFor({ ...routine, activity: activity() }, now)).toBe("failed");

  await act(async () => latest.onRunActivity(bot.id, live(undefined)));
  expect(latest.motionFor(routine, now)).toBe("routine");
  expect(latest.chatMotionFor(routine, THREAD)).toBe("idle");

  const twoPending = { ...routine, pendingApprovals: 2 };
  await act(async () => root.render(createElement(Harness, { roster: [twoPending, sender] })));
  await act(async () => latest.onApprovalAnswered(bot.id));
  expect(latest.motionFor(twoPending, now)).toBe("waiting");

  const onePending = { ...routine, pendingApprovals: 1 };
  await act(async () => root.render(createElement(Harness, { roster: [onePending, sender] })));
  await act(async () => latest.onApprovalAnswered(bot.id));
  expect(latest.motionFor(onePending, now)).toBe("routine");
});

test("only the new bot plays Hatch for the full welcome-run overlap", async () => {
  vi.useFakeTimers();
  const bot = { id: "new", lastActivityAt: null, pendingApprovals: 0, activity: activity(chat(OTHER, { run: { ...idleRun, hasParts: true } })) };
  const other = { ...bot, id: "other" };
  await act(async () => root.render(createElement(Harness, { roster: [bot, other] })));
  await act(async () => latest.onBotCreated(bot.id));
  expect(latest.motionFor(bot, Date.now())).toBe("hatch");
  expect(latest.motionFor(other, Date.now())).toBe("working");

  await act(async () => {
    vi.advanceTimersByTime(400);
    latest.onRunActivity(bot.id, live({ hasParts: false }));
  });
  expect(latest.motionFor(bot, Date.now())).toBe("hatch");
  await act(async () => {
    vi.advanceTimersByTime(ONE_SHOT_MS.hatch - 401);
    latest.onRunActivity(bot.id, live({ hasParts: true }));
  });
  expect(latest.motionFor(bot, Date.now())).toBe("hatch");
  await act(async () => { vi.advanceTimersByTime(1); });
  expect(latest.motionFor(bot, Date.now())).toBe("working");
});

test("a fresh polled completion plays Done once on the bot and its chat, an old one does not", async () => {
  vi.useFakeTimers();
  const bot = { id: "bot", lastActivityAt: new Date().toISOString(), pendingApprovals: 0 };
  const fresh = { ...bot, activity: activity(chat(OTHER, { completedAt: new Date().toISOString() })) };
  const old = { ...bot, id: "old", activity: activity(chat(THREAD, { completedAt: new Date(Date.now() - 30_000).toISOString() })) };
  await act(async () => root.render(createElement(Harness, { roster: [fresh, old] })));
  expect(latest.motionFor(fresh, Date.now())).toBe("done");
  expect(latest.chatMotionFor(fresh, OTHER)).toBe("done");
  expect(latest.motionFor(old, Date.now())).toBe("idle");
  await act(async () => { vi.advanceTimersByTime(ONE_SHOT_MS.done); });
  expect(latest.motionFor(fresh, Date.now())).toBe("idle");
  // The next poll reports the same run: it does not play again.
  await act(async () => root.render(createElement(Harness, { roster: [{ ...fresh }, old] })));
  expect(latest.motionFor(fresh, Date.now())).toBe("idle");
});

test("New message plays on the bot row once, over a run but not over a wait", async () => {
  vi.useFakeTimers();
  const bot = { id: "bot", lastActivityAt: new Date().toISOString(), pendingApprovals: 0, activity: activity(chat(OTHER, { run: { ...idleRun, hasParts: true } })) };
  await act(async () => root.render(createElement(Harness, { roster: [bot] })));
  await act(async () => latest.wiggle([bot.id]));
  expect(latest.motionFor(bot, Date.now())).toBe("new-message");
  expect(latest.motionFor({ ...bot, pendingApprovals: 2 }, Date.now())).toBe("waiting");
  expect(latest.chatMotionFor(bot, OTHER)).toBe("working");
  await act(async () => { vi.advanceTimersByTime(ONE_SHOT_MS["new-message"]); });
  expect(latest.motionFor(bot, Date.now())).toBe("working");
});

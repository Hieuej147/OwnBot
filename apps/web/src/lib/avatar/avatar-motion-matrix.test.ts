import { JSDOM } from "jsdom";
import { act, createElement, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";
import { avatarMotion, chatMotionState, liveRunState, runFailure, runStatus, SLEEP_AFTER_MS } from "@ownbot/client-core";
import { RUN_HANDOFF_TOOLS, type ThreadRunActivity } from "@ownbot/contracts";
import { useBotMotion } from "../bots/use-bot-motion";

const now = Date.now();
const THREAD = "00000000-0000-4000-8000-000000000001";
const OTHER = "00000000-0000-4000-8000-000000000002";

interface Situation {
  running?: boolean;
  queued?: boolean;
  text?: boolean;
  tool?: string;
  waiting?: boolean;
  retry?: boolean;
  source?: "routine" | "handoff";
  outcome?: "completed" | "failed" | "rate-limit" | "stopped";
  asleep?: boolean;
  created?: boolean;
  newMessage?: boolean;
}

type Row = [name: string, situation: Situation, line: string, header: string, botRow: string, chatRow: string, mobile: string];

// line: the status line or run error notice of the open chat ("none" when it shows no avatar).
// header and botRow: the open chat's header and the bot's sidebar row, fed by the live chat.
// chatRow: the row of a chat that is not open, fed by the polled activity. mobile: the same chat
// row in the Android app.
const rows: Row[] = [
  ["no run", {}, "none", "idle", "idle", "idle", "idle"],
  ["queued", { running: true, queued: true }, "waiting", "waiting", "waiting", "waiting", "waiting"],
  ["thinking before any part", { running: true }, "thinking", "thinking", "thinking", "thinking", "thinking"],
  ["tool running", { running: true, tool: "run_command" }, "working", "working", "working", "working", "working"],
  ["text streaming", { running: true, text: true }, "none", "working", "working", "working", "working"],
  ["waiting approval", { running: true, tool: "run_command", waiting: true }, "waiting", "waiting", "waiting", "waiting", "waiting"],
  ["ask_user", { running: true, tool: "ask_user", waiting: true }, "waiting", "waiting", "waiting", "waiting", "waiting"],
  ["provider retry 429", { running: true, retry: true }, "rate-limited", "rate-limited", "rate-limited", "rate-limited", "rate-limited"],
  ["routine run", { running: true, source: "routine" }, "routine", "routine", "routine", "routine", "routine"],
  ["routine task run with output", { running: true, source: "routine", text: true }, "routine", "routine", "routine", "routine", "routine"],
  ["task_create", { running: true, tool: "task_create" }, "handoff", "handoff", "handoff", "handoff", "handoff"],
  ["send_message", { running: true, tool: "send_message" }, "handoff", "handoff", "handoff", "handoff", "handoff"],
  ["answering another bot", { running: true, source: "handoff" }, "handoff", "handoff", "handoff", "handoff", "handoff"],
  ["completed", { outcome: "completed" }, "done", "done", "done", "done", "done"],
  ["failed", { outcome: "failed" }, "failed", "failed", "failed", "failed", "failed"],
  ["rate-limit failure", { outcome: "rate-limit" }, "rate-limited", "rate-limited", "rate-limited", "rate-limited", "rate-limited"],
  ["user stop", { outcome: "stopped" }, "none", "idle", "idle", "idle", "idle"],
  ["asleep", { asleep: true }, "none", "asleep", "asleep", "idle", "idle"],
  ["new bot", { created: true, running: true }, "thinking", "hatch", "hatch", "thinking", "thinking"],
  ["new message", { newMessage: true }, "none", "idle", "new-message", "idle", "idle"],
];

/** Each surface's motion as the code chooses it. */
async function surfaces(s: Situation) {
  const active = s.tool ? { type: "tool-call" as const, toolCallId: "call-1", toolName: s.tool, args: {}, argsText: "{}" } : undefined;
  const activity = { hasParts: !!s.text || !!active, active, waiting: !!s.waiting };
  const retry = s.retry ? "Retrying" : undefined;
  const workerNotice = s.queued ? "Waiting for a worker" : undefined;
  const kind = s.outcome === "failed" ? "unknown" : s.outcome === "rate-limit" ? "rate-limit" : undefined;
  // The status line, or the run error notice after a failure (thread-activity.tsx, run-error-notice.tsx).
  const line = s.outcome === "completed" ? runStatus(activity, { outcome: "completed" })?.motion
    : kind ? avatarMotion({ failure: runFailure(kind) })
    : s.running ? runStatus(activity, { streaming: s.text, source: s.source, retry, workerNotice })?.motion ?? "none" : "none";

  // The same run as the server reports it for a chat that is not open (packages/db listThreadRunActivity).
  const polled: ThreadRunActivity = {
    threadId: OTHER, runId: OTHER, waiting: !!s.waiting, failure: kind ? runFailure(kind)! : null,
    completedAt: s.outcome === "completed" ? new Date(now).toISOString() : null,
    run: s.running ? {
      queued: !!s.queued, retry: !!s.retry, hasParts: activity.hasParts,
      handoff: !!s.tool && RUN_HANDOFF_TOOLS.includes(s.tool), ...(s.source ? { source: s.source } : {}),
    } : null,
  };
  const lastActivityAt = new Date(s.asleep ? now - SLEEP_AFTER_MS - 1 : now).toISOString();
  const bot = { id: "bot", lastActivityAt, pendingApprovals: 0, activity: { running: null, lastFailure: null, chats: [polled] } };
  // The open chat shows the same situation live (use-run-activity.ts).
  const open = { ...bot, activity: { running: null, lastFailure: null, chats: [] } };

  const dom = new JSDOM("<!doctype html><body></body>");
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.window.document);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  let latest!: ReturnType<typeof useBotMotion>;
  function Harness({ roster }: { roster: (typeof bot)[] }) {
    const motion = useBotMotion(roster);
    useEffect(() => { latest = motion; });
    return null;
  }
  try {
    await act(async () => root.render(createElement(Harness, { roster: [open] })));
    await act(async () => {
      latest.onRunActivity(bot.id, {
        threadId: THREAD, failure: runFailure(kind), waitingApproval: activity.waiting,
        run: s.running ? liveRunState(activity, { retry, workerNotice, source: s.source }) : undefined,
      });
      if (s.outcome === "completed") latest.onRunCompleted(bot.id, THREAD);
      if (s.created) latest.onBotCreated(bot.id);
    });
    const header = latest.motionFor(open, now);
    // A message arrives for a bot whose chat is not open.
    if (s.newMessage) await act(async () => latest.wiggle([bot.id]));
    const botRow = latest.motionFor(open, now);
    await act(async () => root.render(createElement(Harness, { roster: [bot] })));
    return {
      line,
      header,
      botRow,
      chatRow: latest.chatMotionFor(bot, OTHER),
      mobile: avatarMotion({ ...chatMotionState(polled), completed: polled.completedAt !== null }),
    };
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    vi.unstubAllGlobals();
  }
}

test.each(rows)("%s: every surface shows the intended motion", async (_name, situation, line, header, botRow, chatRow, mobile) => {
  expect(await surfaces(situation)).toEqual({ line, header, botRow, chatRow, mobile });
});

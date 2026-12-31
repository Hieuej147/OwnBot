import { SLEEP_AFTER_MS } from "@ownbot/client-core";
import type { ThreadRunActivity } from "@ownbot/contracts";
import { expect, test } from "vitest";
import { botRowMotion, chatRowMotion } from "./bot-motion";

const now = Date.parse("2026-12-31T12:00:00Z");
const run = { queued: false, retry: false, hasParts: false, handoff: false };
const chat = (threadId: string, patch: Partial<ThreadRunActivity> = {}): ThreadRunActivity =>
  ({ threadId, runId: threadId, run: null, waiting: false, failure: null, completedAt: null, ...patch });
const bot = (...chats: ThreadRunActivity[]) => ({ activity: { running: null, lastFailure: null, chats }, pendingApprovals: 0, lastActivityAt: new Date(now).toISOString() });

test.each([
  [chat("a", { run: { ...run, queued: true } }), "waiting"],
  [chat("a", { run }), "thinking"],
  [chat("a", { run: { ...run, hasParts: true } }), "working"],
  [chat("a", { run: { ...run, retry: true } }), "rate-limited"],
  [chat("a", { run: { ...run, source: "routine" } }), "routine"],
  [chat("a", { run: { ...run, hasParts: true, handoff: true } }), "handoff"],
  [chat("a", { waiting: true, run }), "waiting"],
  [chat("a", { failure: "failed" }), "failed"],
  [chat("a", { failure: "rate-limit" }), "rate-limited"],
  [chat("a", { completedAt: new Date(now - 1_000).toISOString() }), "done"],
  [chat("a", { completedAt: new Date(now - 30_000).toISOString() }), "idle"],
  [chat("a"), "idle"],
] as const)("a chat row with %o plays %s", (entry, motion) => {
  expect(chatRowMotion(bot(entry), "a", now)).toBe(motion);
});

test("each chat row shows its own run, and the bot row shows the bot across its chats", () => {
  const busy = bot(chat("a", { run: { ...run, hasParts: true } }), chat("b"));
  expect(chatRowMotion(busy, "a", now)).toBe("working");
  expect(chatRowMotion(busy, "b", now)).toBe("idle");
  expect(chatRowMotion(busy, "c", now)).toBe("idle");
  expect(botRowMotion(busy, now)).toBe("working");
  expect(botRowMotion({ ...busy, pendingApprovals: 1 }, now)).toBe("waiting");
  expect(botRowMotion({ ...bot(), lastActivityAt: new Date(now - SLEEP_AFTER_MS - 1).toISOString() }, now)).toBe("asleep");
});

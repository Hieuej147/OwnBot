import { describe, expect, test } from "vitest";
import { avatarMotion, botMotionState, chatMotionState, isAsleep, runFailure, runMotion, SLEEP_AFTER_MS } from "./avatar-motion.ts";

describe("runMotion", () => {
  test.each([
    [{ hasParts: false }, "thinking"],
    [{ hasParts: true }, "working"],
    [{ hasParts: false, queued: true }, "waiting"],
    [{ hasParts: true, queued: true }, "working"],
    [{ hasParts: true, waiting: true }, "waiting"],
    [{ hasParts: true, waiting: true, retry: true }, "rate-limited"],
    [{ hasParts: true, handoff: true, source: "routine" }, "handoff"],
    [{ hasParts: false, source: "handoff" }, "handoff"],
    [{ hasParts: true, source: "handoff" }, "working"],
    [{ hasParts: true, source: "routine" }, "routine"],
  ] as const)("%o plays %s", (run, motion) => {
    expect(runMotion(run)).toBe(motion);
  });
});

describe("avatarMotion", () => {
  const run = { hasParts: true };
  test("a person who must act outranks a failure, and a failure outranks a new bot", () => {
    expect(avatarMotion({ waiting: true, failure: "failed", created: true })).toBe("waiting");
    expect(avatarMotion({ failure: "rate-limit", created: true })).toBe("rate-limited");
    expect(avatarMotion({ created: true, run })).toBe("hatch");
    expect(avatarMotion({ waiting: true, run })).toBe("waiting");
    expect(avatarMotion({ failure: "failed", asleep: true })).toBe("failed");
    expect(avatarMotion({ run, asleep: true })).toBe("working");
  });

  test("New message plays over a run, a run over Done, and Done over sleep", () => {
    expect(avatarMotion({ newMessage: true, run })).toBe("new-message");
    expect(avatarMotion({ run, completed: true })).toBe("working");
    expect(avatarMotion({ completed: true, asleep: true })).toBe("done");
    expect(avatarMotion({ asleep: true })).toBe("asleep");
    expect(avatarMotion({})).toBe("idle");
  });
});

test("botMotionState prefers a waiting chat, then a running one, then a queued one, then the newest", () => {
  const newest = { failure: "failed" } as const;
  const queued = { run: { hasParts: false, queued: true } };
  const running = { run: { hasParts: true } };
  const waiting = { waiting: true };
  expect(botMotionState([newest, queued, running, waiting])).toBe(waiting);
  expect(botMotionState([newest, queued, running])).toBe(running);
  expect(botMotionState([newest, queued])).toBe(queued);
  expect(botMotionState([newest])).toBe(newest);
  expect(botMotionState([])).toEqual({});
});

test("chatMotionState reads the polled chat, and a user stop is no failure", () => {
  const chat = { threadId: "t", runId: "r", run: null, waiting: false, failure: null, completedAt: null };
  expect(avatarMotion(chatMotionState(chat))).toBe("idle");
  expect(avatarMotion(chatMotionState({ ...chat, failure: "rate-limit" }))).toBe("rate-limited");
  expect(avatarMotion(chatMotionState({ ...chat, run: { queued: false, retry: false, hasParts: false, handoff: false, source: "routine" } }))).toBe("routine");
});

test("runFailure and isAsleep", () => {
  expect(runFailure(undefined)).toBeUndefined();
  expect(runFailure("rate-limit")).toBe("rate-limit");
  expect(runFailure("timeout")).toBe("failed");
  const now = Date.parse("2026-12-31T00:00:00Z");
  expect(isAsleep(null, now)).toBe(false);
  expect(isAsleep(new Date(now - SLEEP_AFTER_MS).toISOString(), now)).toBe(false);
  expect(isAsleep(new Date(now - SLEEP_AFTER_MS - 1).toISOString(), now)).toBe(true);
});

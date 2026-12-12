import { describe, expect, test } from "vitest";
import { AVATAR_STATES, MOTIONS } from "./engine/motions";
import { AVATAR_MOTIONS, MOTION_STATES, ONE_SHOT_MS, SLEEP_AFTER_MS, avatarMotion, type AvatarMotionState } from "./avatar-motion";

const NOW = Date.parse("2026-10-15T12:00:00Z");
const idle: AvatarMotionState = {
  phase: "idle",
  failure: null,
  waitingApproval: false,
  justCompleted: false,
  justCreated: false,
  lastActivityAt: new Date(NOW - 60_000).toISOString(),
  now: NOW,
};

describe("avatarMotion", () => {
  test("a bot at rest is idle, also one that has never had a message", () => {
    expect(avatarMotion(idle)).toBe("idle");
    expect(avatarMotion({ ...idle, lastActivityAt: null })).toBe("idle");
  });

  test("a run with no text yet is thinking, a run with text is working", () => {
    expect(avatarMotion({ ...idle, phase: "thinking" })).toBe("thinking");
    expect(avatarMotion({ ...idle, phase: "streaming" })).toBe("working");
  });

  test("a rate limit is rate-limited and any other failure is failed", () => {
    expect(avatarMotion({ ...idle, failure: "rate-limit" })).toBe("rate-limited");
    expect(avatarMotion({ ...idle, failure: "timeout" })).toBe("failed");
  });

  test("a completed run plays Done once, a new bot plays Hatch once", () => {
    expect(avatarMotion({ ...idle, justCompleted: true })).toBe("done");
    expect(avatarMotion({ ...idle, justCreated: true })).toBe("hatch");
  });

  test("no activity for more than 24 hours is asleep; exactly 24 hours is still idle", () => {
    const at = (age: number) => new Date(NOW - age).toISOString();
    expect(avatarMotion({ ...idle, lastActivityAt: at(SLEEP_AFTER_MS + 1) })).toBe("asleep");
    expect(avatarMotion({ ...idle, lastActivityAt: at(SLEEP_AFTER_MS) })).toBe("idle");
  });

  test("a running bot never sleeps, even with old activity", () => {
    const old = new Date(NOW - 3 * SLEEP_AFTER_MS).toISOString();
    expect(avatarMotion({ ...idle, lastActivityAt: old, phase: "thinking" })).toBe("thinking");
    expect(avatarMotion({ ...idle, lastActivityAt: old, phase: "streaming" })).toBe("working");
  });

  test("a live failure takes priority over Hatch and Done", () => {
    const busy = { ...idle, failure: "timeout", justCompleted: true, justCreated: true } as const;
    expect(avatarMotion({ ...busy, phase: "thinking" })).toBe("failed");
    expect(avatarMotion(busy)).toBe("failed");
  });

  test("a pending approval or question takes priority even while a run streams", () => {
    const old = new Date(NOW - 3 * SLEEP_AFTER_MS).toISOString();
    const waiting = { ...idle, waitingApproval: true };
    expect(avatarMotion(waiting)).toBe("waiting");
    expect(avatarMotion({ ...waiting, phase: "thinking" })).toBe("waiting");
    expect(avatarMotion({ ...waiting, phase: "streaming" })).toBe("waiting");
    expect(avatarMotion({ ...waiting, failure: "rate-limit", justCompleted: true, justCreated: true })).toBe("waiting");
    expect(avatarMotion({ ...waiting, lastActivityAt: old })).toBe("waiting");
  });

  test.each(["routine", "handoff"] as const)("%s beats stale background failure, but a live stream takes priority", (running) => {
    const state = { ...idle, backgroundActivity: { running, lastFailure: "failed" as const } };
    expect(avatarMotion(state)).toBe(running);
    expect(avatarMotion({ ...state, phase: "streaming" })).toBe("working");
  });

  test("a failure or a fresh Done wins over asleep", () => {
    const old = new Date(NOW - 3 * SLEEP_AFTER_MS).toISOString();
    expect(avatarMotion({ ...idle, lastActivityAt: old, failure: "rate-limit" })).toBe("rate-limited");
    expect(avatarMotion({ ...idle, lastActivityAt: old, justCompleted: true })).toBe("done");
  });

  test("only returns motions that exist", () => {
    const ids = new Set<string>(AVATAR_MOTIONS.map((motion) => motion.id));
    for (const phase of ["idle", "thinking", "streaming"] as const) {
      for (const failure of [null, "rate-limit", "timeout", "unknown"] as const) {
        for (const flag of [false, true]) {
          const state = { ...idle, phase, failure, waitingApproval: flag, justCompleted: flag, justCreated: flag };
          expect(ids.has(avatarMotion(state))).toBe(true);
        }
      }
    }
  });
});

describe("AVATAR_MOTIONS", () => {
  test("has one motion per engine state, in the engine's order", () => {
    expect(AVATAR_MOTIONS.map((motion) => motion.id)).toEqual([...AVATAR_STATES]);
  });

  test("no longer has the motions without a product state (wink, wide eyes, hexagon, swirl)", () => {
    const ids = AVATAR_MOTIONS.map((motion) => motion.id as string);
    for (const gone of ["wink", "wide", "hexagon", "swirl"]) expect(ids).not.toContain(gone);
  });
});

describe("ONE_SHOT_MS", () => {
  test("is the length of each one-shot engine motion", () => {
    expect(ONE_SHOT_MS).toEqual({ done: 1_600, hatch: 2_400, "new-message": 900 });
    for (const [state, ms] of Object.entries(ONE_SHOT_MS)) expect(MOTIONS[state as keyof typeof ONE_SHOT_MS].once! * 1000).toBe(ms);
  });
});

describe("MOTION_STATES", () => {
  test("names only motions that exist, and the live rows cover what avatarMotion returns", () => {
    const labels = new Set<string>(AVATAR_MOTIONS.map((motion) => motion.label));
    for (const row of MOTION_STATES) expect(labels.has(row.motion.split(",")[0]!)).toBe(true);
    expect(MOTION_STATES.filter((row) => !row.live).map((row) => row.motion)).toEqual([]);
    const byLabel = new Map(AVATAR_MOTIONS.map((motion) => [motion.label, motion.id]));
    const returned = new Set(MOTION_STATES.filter((row) => row.live).flatMap((row) => row.motion.split(", then ").map((label) => byLabel.get(label))));
    for (const id of ["idle", "thinking", "working", "waiting", "rate-limited", "failed", "done", "asleep", "hatch", "new-message", "routine", "handoff"]) {
      expect(returned.has(id as never)).toBe(true);
    }
  });
});

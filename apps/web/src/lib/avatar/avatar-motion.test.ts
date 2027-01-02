import { describe, expect, test } from "vitest";
import { AVATAR_STATES, MOTIONS } from "./engine/motions";
import { ONE_SHOT_MS } from "@ownbot/client-core";
import { AVATAR_MOTIONS, MOTION_STATES } from "./avatar-motion";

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
  test("names only motions that exist, and covers every motion avatarMotion returns", () => {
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

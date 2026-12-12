import { describe, expect, test } from "vitest";
import {
  AVATAR_SHAPES,
  AVATAR_FACES,
  AVATAR_ACCESSORIES,
  AVATAR_V1_ACCESSORIES,
  AVATAR_V1_FACES,
  AVATAR_V1_SHAPES,
  AVATAR_V2_ACCESSORIES,
  AVATAR_V2_FACES,
  AVATAR_V2_SHAPES,
} from "@ownbot/contracts";
import { R, TRANSITION_S, pushCue, sample, type AvatarSpec, type Cue, type Frame } from "./engine";
import { ACCESSORIES, ACCESSORY_SINK, FACES, FACE_FIT } from "./faces";
import { AVATAR_STATES, MOTIONS } from "./motions";
import { avatarSpec } from "./parts";
import { SHAPES, UP, radiusAt } from "./shapes";

const SPEC: AvatarSpec = { shape: "bun", face: "bar", accessory: "antenna" };
const numbers = (text: string) => [...text.matchAll(/-?\d+(?:\.\d+)?(?:e-?\d+)?/g)].map((m) => Number(m[0]));
const LOOPING = AVATAR_STATES.filter((state) => MOTIONS[state].once === undefined);
const ONE_SHOTS = AVATAR_STATES.filter((state) => MOTIONS[state].once !== undefined);

/** Largest change of any number in the geometry between two frames (viewBox units for the matrix). */
function jump(a: Frame, b: Frame): number {
  let worst = 0;
  for (const [x, y] of [
    [a.matrix, b.matrix],
    [a.body, b.body],
    [a.eyes.join(" "), b.eyes.join(" ")],
    [a.acc.join(" "), b.acc.join(" ")],
  ] as const) {
    const before = numbers(x);
    const after = numbers(y);
    expect(after.length).toBe(before.length);
    for (let i = 0; i < before.length; i++) worst = Math.max(worst, Math.abs(before[i]! - after[i]!));
  }
  return Math.max(worst, Math.abs(a.grey - b.grey), Math.abs(a.shadow.rx - b.shadow.rx) / R, Math.abs(a.shadow.o - b.shadow.o));
}

describe("sample", () => {
  test("is a pure function of its arguments", () => {
    const track: Cue[] = [
      { state: "idle", at: 0 },
      { state: "thinking", at: 1 },
    ];
    const first = sample(SPEC, track, 1.17, { phase: 0.3 });
    sample({ ...SPEC, shape: "spark" }, track, 9.4);
    sample(SPEC, [{ state: "done", at: 0 }], 0.5);
    expect(sample(SPEC, track, 1.17, { phase: 0.3 })).toEqual(first);
  });

  test("gives finite geometry for every state, shape, face and accessory over time", () => {
    for (const state of AVATAR_STATES)
      for (const shape of AVATAR_V2_SHAPES)
        for (const [i, face] of AVATAR_V2_FACES.entries()) {
          const accessory = AVATAR_V2_ACCESSORIES[i % AVATAR_V2_ACCESSORIES.length]!;
          for (let t = 0; t < 6; t += 0.37) {
            const frame = sample({ shape, face, accessory }, [{ state, at: 0 }], t);
            const all = [frame.matrix, frame.body, ...frame.eyes, ...frame.acc].join(" ");
            expect(all, `${state}/${shape}/${face}@${t}`).not.toMatch(/NaN|Infinity/);
            for (const fx of frame.fx) for (const value of Object.values(fx)) if (typeof value === "number") expect(Number.isFinite(value)).toBe(true);
            expect(frame.shadow.o).toBeGreaterThanOrEqual(0);
            expect(frame.shadow.o).toBeLessThanOrEqual(1);
          }
        }
  });

  test("draws the same still frame at any time under reduced motion", () => {
    for (const state of AVATAR_STATES) {
      const track: Cue[] = [{ state, at: 0 }];
      expect(sample(SPEC, track, 0.2, { still: true }), state).toEqual(sample(SPEC, track, 7.9, { still: true }));
    }
  });

  test("under reduced motion cuts to the new state's still frame, no blend", () => {
    const track: Cue[] = [
      { state: "idle", at: 0 },
      { state: "working", at: 5 },
    ];
    expect(sample(SPEC, track, 5.01, { still: true })).toEqual(sample(SPEC, [{ state: "working", at: 0 }], 0, { still: true }));
  });

  test("the still frames of Working and Waiting show their state (ring, badge)", () => {
    expect(sample(SPEC, [{ state: "working", at: 0 }], 0, { still: true }).fx.filter((fx) => fx.k === "ring")).toHaveLength(2);
    expect(sample(SPEC, [{ state: "waiting", at: 0 }], 0, { still: true }).fx.map((fx) => fx.k)).toEqual(["badge"]);
  });

  test("holds a one-shot's last pose after it ends", () => {
    for (const state of ONE_SHOTS) {
      const track: Cue[] = [{ state, at: 0 }];
      expect(sample(SPEC, track, MOTIONS[state].once!), state).toEqual(sample(SPEC, track, 30));
    }
  });

  test("with replay, a one-shot plays again after a gap (studio previews)", () => {
    for (const state of ONE_SHOTS) {
      const track: Cue[] = [{ state, at: 0 }];
      const cycle = MOTIONS[state].once! + 0.9;
      expect(jump(sample(SPEC, track, 0.3, { replay: true }), sample(SPEC, track, cycle + 0.3, { replay: true })), state).toBeLessThan(1e-6);
      expect(sample(SPEC, track, 0.3, { replay: true })).toEqual(sample(SPEC, track, 0.3));
    }
    const idle: Cue[] = [{ state: "idle", at: 0 }];
    expect(sample(SPEC, idle, 5, { replay: true })).toEqual(sample(SPEC, idle, 5));
  });

  test("the one-shots are Done, Hatch and New message", () => {
    expect(ONE_SHOTS).toEqual(["done", "hatch", "new-message"]);
  });

  test("does not jump when the state changes", () => {
    for (const from of AVATAR_STATES)
      for (const to of AVATAR_STATES) {
        if (from === to) continue;
        const track: Cue[] = [
          { state: from, at: 0 },
          { state: to, at: 2 },
        ];
        expect(jump(sample(SPEC, track, 2 - 1e-4), sample(SPEC, track, 2 + 1e-4)), `${from} → ${to}`).toBeLessThan(0.05);
      }
  });

  test("does not jump when the state changes again mid-transition", () => {
    for (const a of LOOPING)
      for (const b of AVATAR_STATES)
        for (const c of AVATAR_STATES) {
          if (a === b || b === c) continue;
          let track: Cue[] = [{ state: a, at: 0 }];
          track = pushCue(track, { state: b, at: 2 });
          const at = 2 + TRANSITION_S / 2;
          const before = sample(SPEC, track, at - 1e-4);
          track = pushCue(track, { state: c, at });
          expect(track).toHaveLength(3);
          expect(jump(before, sample(SPEC, track, at + 1e-4)), `${a} → ${b} → ${c}`).toBeLessThan(0.05);
        }
  });

  test("lands exactly on the new state once the transition is over", () => {
    const track: Cue[] = [
      { state: "idle", at: 0 },
      { state: "asleep", at: 1 },
    ];
    expect(sample(SPEC, track, 1 + TRANSITION_S + 0.5)).toEqual(sample(SPEC, [{ state: "asleep", at: 1 }], 1 + TRANSITION_S + 0.5));
  });

  test("phase shifts looping states and leaves one-shots alone", () => {
    const idle: Cue[] = [{ state: "idle", at: 0 }];
    expect(sample(SPEC, idle, 1, { phase: 1.3 })).toEqual(sample(SPEC, idle, 2.3));
    const done: Cue[] = [{ state: "done", at: 0 }];
    expect(sample(SPEC, done, 0.5, { phase: 1.3 })).toEqual(sample(SPEC, done, 0.5));
  });
});

describe("pushCue", () => {
  test("keeps only the cues still blending", () => {
    let track: Cue[] = [{ state: "idle", at: 0 }];
    for (let i = 1; i <= 20; i++) track = pushCue(track, { state: i % 2 ? "thinking" : "idle", at: i });
    expect(track).toHaveLength(2);
    track = pushCue(track, { state: "done", at: 20.1 });
    expect(track).toHaveLength(3);
  });
});

describe("faces", () => {
  test("keep both eyes inside every shape at rest", () => {
    for (const shape of AVATAR_V2_SHAPES)
      for (const id of AVATAR_V2_FACES) {
        const face = FACES[id];
        const fit = FACE_FIT[shape];
        const cx = face.gap * fit.spread;
        const cy = face.y + fit.dy;
        for (const [x, y] of [
          [cx + face.w / 2, cy - face.h / 2],
          [cx + face.w / 2, cy + face.h / 2],
          [-cx - face.w / 2, cy - face.h / 2],
        ] as const) {
          expect(Math.hypot(x, y), `${shape}/${id}`).toBeLessThan(radiusAt(SHAPES[shape], Math.atan2(y, x)) - 0.08);
        }
      }
  });
});

describe("accessories", () => {
  test("ears stick out of every shape: at least half of each ear is outside the body", () => {
    for (const shape of AVATAR_V2_SHAPES) {
      const frame = sample({ ...SPEC, shape, accessory: "ears" }, [{ state: "idle", at: 0 }], 0, { still: true });
      expect(frame.acc).toHaveLength(2);
      for (const [i, part] of ACCESSORIES.ears.entries()) {
        // An ear is a circle "M x y a r r …": its centre is (x + r, y) in the part's frame.
        const [mx, my, radius] = numbers(part.d);
        const [tx, ty, degrees] = numbers(frame.acc[i]!);
        const turn = (degrees! * Math.PI) / 180;
        const lx = mx! + radius!;
        const x = tx! + lx * Math.cos(turn) - my! * Math.sin(turn);
        const y = ty! + lx * Math.sin(turn) + my! * Math.cos(turn);
        expect(Math.hypot(x, y), `${shape} ear ${i}`).toBeGreaterThanOrEqual(radiusAt(SHAPES[shape], Math.atan2(y, x)) - 0.01);
      }
    }
  });

  test("the other accessories sit on the top of the outline", () => {
    for (const shape of AVATAR_V2_SHAPES)
      for (const accessory of ["antenna", "leaf", "halo"] as const) {
        const frame = sample({ ...SPEC, shape, accessory }, [{ state: "idle", at: 0 }], 0, { still: true });
        for (const transform of frame.acc) {
          const [x, y] = numbers(transform);
          expect(x).toBeCloseTo(0, 2);
          expect(y).toBeCloseTo(-(radiusAt(SHAPES[shape], UP) - ACCESSORY_SINK), 2);
        }
      }
  });

  test("none draws nothing", () => {
    expect(sample({ ...SPEC, accessory: "none" }, [{ state: "idle", at: 0 }], 0).acc).toEqual([]);
  });
});

describe("avatarSpec", () => {
  test("draws legacy shape IDs as their current equivalents", () => {
    expect(AVATAR_V1_SHAPES.map((shape) => avatarSpec({ shape, face: "dots", accessory: "none" }).shape)).toEqual([
      "bun", "loaf", "gem", "blob", "bean", "petal",
    ]);
    expect(AVATAR_V1_FACES.map((face) => avatarSpec({ shape: "round", face, accessory: "none" }).face)).toEqual([
      "bead", "bar", "block", "crescent",
    ]);
    expect(AVATAR_V1_ACCESSORIES.map((accessory) => avatarSpec({ shape: "round", face: "dots", accessory }).accessory)).toEqual([
      "none", "antenna", "leaf", "halo",
    ]);
  });

  test("keeps v2 ids as they are, and every catalogue id maps to something the engine draws", () => {
    for (const shape of AVATAR_V2_SHAPES) expect(avatarSpec({ shape, face: "bar", accessory: "none" }).shape).toBe(shape);
    for (const face of AVATAR_V2_FACES) expect(avatarSpec({ shape: "bun", face, accessory: "none" }).face).toBe(face);
    for (const accessory of AVATAR_V2_ACCESSORIES) expect(avatarSpec({ shape: "bun", face: "bar", accessory }).accessory).toBe(accessory);
    for (const shape of AVATAR_SHAPES) expect(SHAPES[avatarSpec({ shape, face: "bar", accessory: "none" }).shape]).toBeDefined();
    for (const face of AVATAR_FACES) expect(FACES[avatarSpec({ shape: "bun", face, accessory: "none" }).face]).toBeDefined();
    for (const accessory of AVATAR_ACCESSORIES) expect(ACCESSORIES[avatarSpec({ shape: "bun", face: "bar", accessory }).accessory]).toBeDefined();
  });
});

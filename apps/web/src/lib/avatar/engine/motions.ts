// Each avatar state has a motion defined by a pure pose(t) function. The engine blends poses
// between states. All timings and curves are OwnBot's own.
import { RUN_DONE_MS } from "@ownbot/client-core";
import { EXPRESSIONS, type FaceParams } from "./faces";
import { TAU, clamp, easeInCubic, easeOutCubic, hash01, hump, loop, osc, plateau, shake, smootherstep, spring } from "./math";
import { CIRCLE, type Profile } from "./shapes";

const doneSeconds = RUN_DONE_MS / 1000;

/** What an effect is painted with: the bot's colour or its darker tone. Glyphs use the text colour, badges `primary`. */
export type Tone = "body" | "dark";
export type GlyphId = "bang" | "ask" | "play";

/** Effects, in body-radius units around the body centre (they follow the body's offset). */
export type Fx =
  | { k: "dot"; x: number; y: number; r: number; o: number; tone: Tone }
  /** A ring round the body in the bot's colour; with `dash`, only that fraction of it, turned by `rot`. */
  | { k: "ring"; r: number; w: number; o: number; dash?: number; rot?: number }
  | { k: "glyph"; g: GlyphId; x: number; y: number; s: number; o: number }
  /** A disc on the outline at `angle`, with a pulse ring (0..1 through one pulse). */
  | { k: "badge"; angle: number; s: number; o: number; g: GlyphId; pulse: number };

export interface EyeMods {
  /** Gaze offset of both eyes. */
  dx: number;
  dy: number;
  /** 1 = open, 0 = shut (vertical squash). */
  open: number;
  scale: number;
  /** A face the eyes morph towards, by `exprAmt`. */
  expr: FaceParams | null;
  exprAmt: number;
}

export interface Pose {
  /** Body offset (up is negative), rotation (radians) and squash about the seat of the body. */
  y: number;
  rot: number;
  sx: number;
  sy: number;
  /** The silhouette morphs towards this profile by `morphAmt`. */
  morph: Profile | null;
  morphAmt: number;
  eyes: EyeMods;
  /** How far the body colour moves towards its own grey (0..1). */
  grey: number;
  /** Floor shadow size, 1 = resting. */
  shadow: number;
  /** Accessory tilt (radians) on top of the body's. */
  accRot: number;
  fx: Fx[];
}

const REST_EYES: EyeMods = { dx: 0, dy: 0, open: 1, scale: 1, expr: null, exprAmt: 0 };

function pose(p: Partial<Omit<Pose, "eyes">> & { eyes?: Partial<EyeMods> } = {}): Pose {
  return {
    y: 0,
    rot: 0,
    sx: 1,
    sy: 1,
    morph: null,
    morphAmt: 0,
    grey: 0,
    shadow: 1,
    accRot: 0,
    fx: [],
    ...p,
    eyes: { ...REST_EYES, ...p.eyes },
  };
}

/** Blinks: one per 3.6 s slot at a hashed moment, sometimes a double blink. Pure in t. */
export function blink(t: number): number {
  const slot = 3.6;
  const index = Math.floor(t / slot);
  const local = t - index * slot;
  const at = 0.5 + hash01(index * 7 + 3) * 2.6;
  let lid = lidAt(local - at);
  if (hash01(index * 13 + 5) < 0.22) lid = Math.min(lid, lidAt(local - at - 0.3));
  return lid;
}

function lidAt(since: number): number {
  const length = 0.16;
  if (since < 0 || since > length) return 1;
  const u = since / length;
  return u < 0.4 ? 1 - u / 0.4 : (u - 0.4) / 0.6;
}

/** Height of a jump of `peak` over u ∈ [0, 1] (parabola). */
const arc = (u: number, peak: number) => (u <= 0 || u >= 1 ? 0 : peak * 4 * u * (1 - u));

export const AVATAR_STATES = [
  "idle",
  "thinking",
  "working",
  "waiting",
  "rate-limited",
  "failed",
  "done",
  "hatch",
  "asleep",
  "new-message",
  "routine",
  "handoff",
] as const;
export type AvatarState = (typeof AVATAR_STATES)[number];

export interface Motion {
  /** A one-shot plays for `once` seconds and then holds its last pose; the others loop forever. */
  once?: number;
  /** The frame drawn under prefers-reduced-motion (local time, seconds). */
  still: number;
  pose(t: number): Pose;
}

const sparks = (u: number, count: number, from: number, reach: number, r: number, o: number): Fx[] =>
  Array.from({ length: count }, (_, i) => {
    const angle = -Math.PI / 2 + (i / count) * TAU;
    const distance = from + reach * easeOutCubic(u);
    return { k: "dot", x: Math.cos(angle) * distance, y: Math.sin(angle) * distance, r: r * (1 - 0.5 * u), o, tone: "body" } as const;
  });

export const MOTIONS: Readonly<Record<AvatarState, Motion>> = {
  // Breathe: slow breath, blinks, a glance aside now and then.
  idle: {
    still: 0,
    pose: (t) => {
      const side = Math.floor(t / 7) % 2 ? 1 : -1;
      return pose({
        sy: 1 + 0.02 * osc(t, 4.4),
        sx: 1 - 0.012 * osc(t, 4.4),
        eyes: { open: blink(t), dx: 0.05 * side * plateau(loop(t, 7), 0.35, 0.42, 0.62, 0.7) },
      });
    },
  },
  // Ponder: looks up while three thought dots light in turn.
  thinking: {
    still: 0.6,
    pose: (t) =>
      pose({
        rot: -0.05 + 0.025 * osc(t, 2.8),
        eyes: { dx: 0.05, dy: -0.07, open: blink(t) },
        fx: (
          [
            [0.62, -1.06, 0.06],
            [0.86, -1.3, 0.08],
            [1.14, -1.52, 0.105],
          ] as const
        ).map(([x, y, r], i) => ({ k: "dot", x, y, r, o: 0.25 + 0.75 * hump(loop(t, 1.5), 0.2 + 0.2 * i, 0.3), tone: "dark" }) as const),
      }),
  },
  // Ring: a progress arc circles the body and the eyes follow it; its still frame alone says "running".
  working: {
    still: 0.3,
    pose: (t) => {
      const angle = (TAU * t) / 1.6 - Math.PI / 2;
      return pose({
        eyes: { dx: 0.04 * Math.cos(angle), dy: 0.04 * Math.sin(angle), open: 0.9 },
        fx: [
          { k: "ring", r: 1.32, w: 0.07, o: 0.16 },
          { k: "ring", r: 1.32, w: 0.07, o: 0.95, dash: 0.26, rot: angle },
        ],
      });
    },
  },
  // Raise: leans towards a pulsing ? badge.
  waiting: {
    still: 0,
    pose: (t) =>
      pose({
        rot: 0.06 + 0.012 * osc(t, 2.4),
        eyes: { dx: 0.05, dy: -0.05, open: blink(t) },
        fx: [{ k: "badge", angle: -0.75, s: 0.3, o: 1, g: "ask", pulse: loop(t, 1.2) }],
      }),
  },
  // Pause: greyed, eyes become pause bars, gentle bob.
  "rate-limited": {
    still: 0,
    pose: (t) =>
      pose({
        y: -0.02 * (0.5 - 0.5 * Math.cos((TAU * t) / 2.4)),
        grey: 0.35,
        eyes: { expr: EXPRESSIONS.pause, exprAmt: 1 },
      }),
  },
  // Slump: sags and greys, sad eyes, a ! above in the text colour (never red).
  failed: {
    still: 0,
    pose: (t) =>
      pose({
        y: 0.03,
        rot: 0.05,
        sy: 0.9 + 0.01 * osc(t, 3.2),
        sx: 1.06,
        grey: 0.55,
        eyes: { expr: EXPRESSIONS.sad, exprAmt: 1, open: 0.9 },
        fx: [{ k: "glyph", g: "bang", x: 0.05, y: -1.45 + 0.04 * osc(t, 3.2), s: 0.22, o: 0.9 }],
      }),
  },
  // Hop: crouch, hop, land; happy eyes; sparks in the bot colour.
  done: {
    once: doneSeconds,
    still: 0.55,
    pose: (t) => {
      const u = t / doneSeconds;
      const crouch = hump(u, 0.08, 0.08);
      const height = arc((u - 0.15) / 0.4, 0.32);
      const land = hump(u, 0.6, 0.06);
      const sparkU = clamp((u - 0.3) / 0.45);
      return pose({
        y: -height,
        sy: 1 - 0.12 * crouch + 0.08 * hump(u, 0.25, 0.1) - 0.1 * land,
        sx: 1 + 0.08 * crouch + 0.07 * land,
        shadow: 1 - height * 1.6,
        eyes: { expr: EXPRESSIONS.happy, exprAmt: plateau(u, 0.1, 0.2, 0.85, 1) },
        fx: sparkU > 0 && sparkU < 1 ? sparks(sparkU, 6, 1.1, 0.55, 0.075, plateau(sparkU, 0, 0.1, 0.5, 1)) : [],
      });
    },
  },
  // Grow: springs up from a dot, the circle becomes its shape, the eyes open.
  hatch: {
    once: 2.4,
    still: 2.4,
    pose: (t) => {
      const s = Math.max(0.001, spring(t, 1.3, 4.5));
      return pose({
        sx: s,
        sy: s,
        y: (1 - s) * 0.9,
        shadow: s,
        morph: CIRCLE,
        morphAmt: 1 - smootherstep((t - 0.6) / 0.8),
        eyes: { open: smootherstep((t - 1.0) / 0.3) },
      });
    },
  },
  // Doze: closed eyes, deep slow breath, the accessory droops.
  asleep: {
    still: 0,
    pose: (t) =>
      pose({
        sy: 1 + 0.03 * osc(t, 5),
        sx: 1 - 0.012 * osc(t, 5),
        grey: 0.2,
        accRot: 0.1,
        eyes: { expr: EXPRESSIONS.closed, exprAmt: 1 },
      }),
  },
  // Wiggle: a damped side-to-side rock.
  "new-message": {
    once: 0.9,
    still: 0.9,
    pose: (t) => pose({ rot: 0.14 * shake(t / 0.9, 2.5, 4.5) }),
  },
  // Launch: crouches, jumps, a play mark rises.
  routine: {
    still: 0.75,
    pose: (t) => {
      const u = loop(t, 2.4);
      const crouch = hump(u, 0.1, 0.1);
      const jump = hump(u, 0.3, 0.15);
      return pose({
        y: -0.2 * jump,
        sy: 1 - 0.1 * crouch + 0.05 * jump,
        sx: 1 + 0.06 * crouch,
        shadow: 1 - 0.4 * jump,
        eyes: { open: blink(t), dy: -0.03 },
        fx: [{ k: "glyph", g: "play", x: 0, y: -1.5 - 0.15 * hump(u, 0.3, 0.2), s: 0.22, o: plateau(u, 0.2, 0.3, 0.75, 0.95) }],
      });
    },
  },
  // Pass: leans right, a drop of itself flies off.
  handoff: {
    still: 1.1,
    pose: (t) => {
      const u = loop(t, 2.6);
      const p = clamp((u - 0.25) / 0.45);
      return pose({
        rot: 0.1 * plateau(u, 0, 0.2, 0.6, 0.85),
        eyes: { dx: 0.06, open: blink(t) },
        fx: [{ k: "dot", x: 0.85 + 1.1 * easeInCubic(p), y: -0.2 - 0.3 * Math.sin(Math.PI * p), r: 0.2 - 0.08 * p, o: plateau(u, 0.2, 0.3, 0.6, 0.75), tone: "body" }],
      });
    },
  },
};

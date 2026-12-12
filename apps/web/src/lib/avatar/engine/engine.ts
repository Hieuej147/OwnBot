// The v2 avatar sampler: sample(spec, track, t) is a pure function of its arguments. No clock, no
// DOM, no framework: the same inputs always give the same frame, so it is testable in node and a
// reduced-motion frame is just sample() at the motion's `still` time.
import type { AvatarAccessoryV2, AvatarFaceV2, AvatarShapeV2 } from "@ownbot/contracts";
import { ACCESSORIES, ACCESSORY_SINK, FACES, FACE_FIT, eyePath, mixFace, type FaceParams } from "./faces";
import { clamp, lerp, r3, smootherstep } from "./math";
import { MOTIONS, type AvatarState, type Fx, type GlyphId, type Tone } from "./motions";
import { DOWN, SHAPES, UP, mixProfiles, profilePath, radiusAt, type Profile } from "./shapes";

/** Body radius in viewBox units; the viewBox leaves room above for badges and glyphs. */
export const R = 30;
export const VIEWBOX = "-50 -56 100 100";
/** Where the floor shadow sits (viewBox y). */
export const FLOOR_Y = R * 1.12;

export interface AvatarSpec {
  shape: AvatarShapeV2;
  face: AvatarFaceV2;
  accessory: AvatarAccessoryV2;
}

/** A state the avatar entered at time `at` (seconds, same clock as sample's t). */
export interface Cue {
  state: AvatarState;
  at: number;
}

/** Every state change blends over this many seconds (smootherstep). */
export const TRANSITION_S = 0.4;

export interface SampleOptions {
  /** Reduced motion: draw the last state's still frame, no blending. */
  still?: boolean;
  /** Per-avatar time offset for looping states, so a page of avatars does not move in lockstep. */
  phase?: number;
  /** Studio previews: a one-shot plays again after a short gap instead of holding its last pose. */
  replay?: boolean;
}

const REPLAY_GAP_S = 0.9;

interface Resolved {
  radii: Profile;
  y: number;
  rot: number;
  sx: number;
  sy: number;
  face: FaceParams;
  dx: number;
  dy: number;
  open: number;
  scale: number;
  grey: number;
  shadow: number;
  accRot: number;
  fx: Fx[];
}

function localTime(cue: Cue, t: number, options: SampleOptions): number {
  const motion = MOTIONS[cue.state];
  if (options.still) return motion.still;
  const local = t - cue.at;
  if (motion.once !== undefined) return clamp(options.replay ? local % (motion.once + REPLAY_GAP_S) : local, 0, motion.once);
  return Math.max(0, local) + (options.phase ?? 0);
}

function resolve(spec: AvatarSpec, cue: Cue, t: number, options: SampleOptions): Resolved {
  const p = MOTIONS[cue.state].pose(localTime(cue, t, options));
  const shape = SHAPES[spec.shape];
  const radii = p.morph && p.morphAmt !== 0 ? mixProfiles(shape, p.morph, p.morphAmt) : shape;
  const fit = FACE_FIT[spec.shape];
  const fitted = (face: FaceParams): FaceParams => ({ ...face, gap: face.gap * fit.spread, y: face.y + fit.dy });
  const base = fitted(FACES[spec.face]);
  const face = p.eyes.expr && p.eyes.exprAmt !== 0 ? mixFace(base, fitted(p.eyes.expr), p.eyes.exprAmt) : base;
  return {
    radii,
    y: p.y,
    rot: p.rot,
    sx: p.sx,
    sy: p.sy,
    face,
    dx: p.eyes.dx,
    dy: p.eyes.dy,
    open: p.eyes.open,
    scale: p.eyes.scale,
    grey: p.grey,
    shadow: p.shadow,
    accRot: p.accRot,
    fx: p.fx,
  };
}

const fade = (fx: readonly Fx[], amount: number): Fx[] => fx.map((effect) => ({ ...effect, o: effect.o * amount }));

function blend(a: Resolved, b: Resolved, w: number): Resolved {
  return {
    radii: mixProfiles(a.radii, b.radii, w),
    y: lerp(a.y, b.y, w),
    rot: lerp(a.rot, b.rot, w),
    sx: lerp(a.sx, b.sx, w),
    sy: lerp(a.sy, b.sy, w),
    face: mixFace(a.face, b.face, w),
    dx: lerp(a.dx, b.dx, w),
    dy: lerp(a.dy, b.dy, w),
    open: lerp(a.open, b.open, w),
    scale: lerp(a.scale, b.scale, w),
    grey: lerp(a.grey, b.grey, w),
    shadow: lerp(a.shadow, b.shadow, w),
    accRot: lerp(a.accRot, b.accRot, w),
    // Effects cross-fade; the geometry of one state's effects never morphs into another's.
    fx: [...fade(a.fx, clamp(1 - w)), ...fade(b.fx, clamp(w))],
  };
}

/**
 * Adds a cue and drops the ones that no longer matter: every cue before the last one whose
 * transition had finished when the new cue starts.
 */
export function pushCue(track: readonly Cue[], cue: Cue): Cue[] {
  const next = [...track, cue];
  let start = 0;
  for (let i = 0; i < next.length - 1; i++) if (next[i]!.at + (i === 0 ? 0 : TRANSITION_S) <= cue.at) start = i;
  return next.slice(start);
}

export type FxOut =
  | { k: "dot"; cx: number; cy: number; r: number; o: number; tone: Tone }
  | { k: "ring"; cx: number; cy: number; r: number; w: number; o: number; dash?: number; rot: number }
  | { k: "glyph"; g: GlyphId; x: number; y: number; s: number; o: number }
  | { k: "badge"; x: number; y: number; s: number; o: number; g: GlyphId; pulse: number };

export interface Frame {
  /** SVG matrix() of the body group: the body, eyes and accessory are drawn in body-radius units inside it. */
  matrix: string;
  body: string;
  eyes: [string, string];
  /** A transform per accessory part, inside the body group: where on the outline it sits and its tilt. */
  acc: string[];
  /** How far the body colour moves towards its own grey (0..1). */
  grey: number;
  /** Floor shadow half-width (viewBox units) and opacity relative to resting (1). */
  shadow: { rx: number; o: number };
  fx: FxOut[];
}

/**
 * The frame at time t. `track` holds the cues still blending (pushCue keeps it short); with
 * `still`, only the last cue counts and it is drawn at its still time.
 */
export function sample(spec: AvatarSpec, track: readonly Cue[], t: number, options: SampleOptions = {}): Frame {
  const cues = options.still ? track.slice(-1) : track;
  let r = resolve(spec, cues[0]!, t, options);
  for (let i = 1; i < cues.length; i++) {
    const u = (t - cues[i]!.at) / TRANSITION_S;
    const next = resolve(spec, cues[i]!, t, options);
    r = u >= 1 ? next : u <= 0 ? r : blend(r, next, smootherstep(u));
  }
  return frameOf(spec, r);
}

const DEG = 180 / Math.PI;

function frameOf(spec: AvatarSpec, r: Resolved): Frame {
  const cos = Math.cos(r.rot);
  const sin = Math.sin(r.rot);
  // Rotate about the centre, then squash about the seat of the body, so a squash stays on the floor.
  const seat = radiusAt(r.radii, DOWN);
  const m = [R * r.sx * cos, R * r.sy * sin, -R * r.sx * sin, R * r.sy * cos, 0, R * (r.y + seat * (1 - r.sy))];
  const toView = (lx: number, ly: number) => ({ x: m[0]! * lx + m[2]! * ly + m[4]!, y: m[1]! * lx + m[3]! * ly + m[5]! });

  const eye = (side: -1 | 1) => eyePath(r.face, side * r.face.gap + r.dx, r.face.y + r.dy, clamp(r.open), r.scale);
  const lift = clamp(-r.y, 0, 2);

  const acc = ACCESSORIES[spec.accessory].map((part) => {
    const reach = radiusAt(r.radii, part.at) - ACCESSORY_SINK;
    const turn = (part.at - UP + r.accRot) * DEG;
    return `translate(${r3(Math.cos(part.at) * reach)} ${r3(Math.sin(part.at) * reach)}) rotate(${Math.round(turn * 10) / 10})`;
  });

  const fx: FxOut[] = [];
  for (const effect of r.fx) {
    if (effect.o <= 0.01) continue;
    switch (effect.k) {
      case "dot":
        fx.push({ k: "dot", cx: R * effect.x, cy: R * (r.y + effect.y), r: R * effect.r, o: effect.o, tone: effect.tone });
        break;
      case "ring":
        fx.push({ k: "ring", cx: 0, cy: R * r.y, r: R * effect.r, w: R * effect.w, o: effect.o, dash: effect.dash, rot: effect.rot ?? 0 });
        break;
      case "glyph":
        fx.push({ k: "glyph", g: effect.g, x: R * effect.x, y: R * (r.y + effect.y), s: R * effect.s, o: effect.o });
        break;
      case "badge": {
        const reach = radiusAt(r.radii, effect.angle) + 0.02;
        const at = toView(Math.cos(effect.angle) * reach, Math.sin(effect.angle) * reach);
        fx.push({ k: "badge", x: at.x, y: at.y, s: R * effect.s, o: effect.o, g: effect.g, pulse: effect.pulse });
        break;
      }
    }
  }

  return {
    matrix: `matrix(${m.map(r3).join(" ")})`,
    body: profilePath(r.radii),
    eyes: [eye(-1), eye(1)],
    acc,
    grey: clamp(r.grey),
    shadow: { rx: R * 0.72 * clamp(r.shadow * (1 - 0.35 * lift), 0, 1.4) * r.sx, o: clamp(r.shadow * (1 - lift)) },
    fx,
  };
}

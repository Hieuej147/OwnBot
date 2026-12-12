// Faces and accessories. An eye is one parametric outline (a superellipse that can be bent into an
// arc), so every face can morph into every other by lerping numbers. Units: body radius = 1.
import type { AvatarAccessoryV2, AvatarFaceV2, AvatarShapeV2 } from "@ownbot/contracts";
import { lerp } from "./math";
import { UP, closedSpline } from "./shapes";

export interface FaceParams {
  /** Eye width and height. */
  w: number;
  h: number;
  /** Superellipse exponent: 2 = ellipse, 4+ = rounded rectangle. */
  n: number;
  /** Lifts the middle of the eye (positive = ^ happy arc, negative = ∪). */
  bend: number;
  /** Half the distance between the two eye centres. */
  gap: number;
  /** Vertical position of the eyes. */
  y: number;
}

export const FACES: Readonly<Record<AvatarFaceV2, FaceParams>> = {
  bar: { w: 0.13, h: 0.3, n: 4, bend: 0, gap: 0.3, y: -0.06 },
  bead: { w: 0.17, h: 0.17, n: 2, bend: 0, gap: 0.31, y: -0.04 },
  block: { w: 0.2, h: 0.18, n: 5, bend: 0, gap: 0.3, y: -0.04 },
  // Two wide eyes that overlap in the middle read as one visor.
  visor: { w: 0.42, h: 0.13, n: 5, bend: 0, gap: 0.16, y: -0.08 },
  crescent: { w: 0.24, h: 0.08, n: 2.4, bend: 0.09, gap: 0.3, y: -0.04 },
  slit: { w: 0.22, h: 0.06, n: 3, bend: 0, gap: 0.3, y: -0.04 },
};

/** Faces a motion can morph the eyes into (not user-selectable). */
export const EXPRESSIONS = {
  happy: { w: 0.24, h: 0.085, n: 2.4, bend: 0.1, gap: 0.3, y: -0.06 },
  closed: { w: 0.22, h: 0.06, n: 2.4, bend: -0.06, gap: 0.3, y: 0.0 },
  pause: { w: 0.11, h: 0.32, n: 6, bend: 0, gap: 0.15, y: -0.04 },
  sad: { w: 0.2, h: 0.12, n: 2.2, bend: -0.07, gap: 0.3, y: 0.04 },
} as const satisfies Record<string, FaceParams>;

/**
 * Per-shape face nudge: the eyes sit a little lower on shapes with a domed top and a little wider
 * on wide ones. A table resolved by hand, not computed per frame.
 */
export const FACE_FIT: Readonly<Record<AvatarShapeV2, { dy: number; spread: number }>> = {
  bun: { dy: 0.02, spread: 1.05 },
  bean: { dy: 0.04, spread: 1.08 },
  tuft: { dy: 0.04, spread: 1 },
  petal: { dy: 0, spread: 1 },
  gem: { dy: 0.02, spread: 0.94 },
  loaf: { dy: 0.04, spread: 1.06 },
  spark: { dy: 0, spread: 0.92 },
  blob: { dy: 0.02, spread: 1 },
};

export function mixFace(a: FaceParams, b: FaceParams, t: number): FaceParams {
  return {
    w: lerp(a.w, b.w, t),
    h: lerp(a.h, b.h, t),
    n: lerp(a.n, b.n, t),
    bend: lerp(a.bend, b.bend, t),
    gap: lerp(a.gap, b.gap, t),
    y: lerp(a.y, b.y, t),
  };
}

const EYE_POINTS = 24;
const EYE_COS = Array.from({ length: EYE_POINTS }, (_, i) => Math.cos((i / EYE_POINTS) * Math.PI * 2));
const EYE_SIN = Array.from({ length: EYE_POINTS }, (_, i) => Math.sin((i / EYE_POINTS) * Math.PI * 2));

/** Most frames repeat the eyes of the frame before (between blinks): their outline is looked up, not rebuilt. */
const EYE_CACHE = new Map<string, string>();
const EYE_CACHE_SIZE = 512;

/** Outline of one eye centred on (cx, cy). `open` squashes it vertically (blinks). */
export function eyePath(face: FaceParams, cx: number, cy: number, open: number, scale: number): string {
  const key = `${face.w} ${face.h} ${face.n} ${face.bend} ${cx} ${cy} ${open} ${scale}`;
  const cached = EYE_CACHE.get(key);
  if (cached !== undefined) return cached;
  const hw = (face.w * scale) / 2;
  // A closed eye keeps a hairline so it reads as a line, not as nothing.
  const hh = Math.max(0.022, (face.h * scale * open) / 2);
  const xs = new Float64Array(EYE_POINTS);
  const ys = new Float64Array(EYE_POINTS);
  for (let i = 0; i < EYE_POINTS; i++) {
    const c = EYE_COS[i]!;
    const s = EYE_SIN[i]!;
    const x = Math.sign(c) * Math.abs(c) ** (2 / face.n) * hw;
    const y = Math.sign(s) * Math.abs(s) ** (2 / face.n) * hh;
    const across = hw > 0 ? x / hw : 0;
    xs[i] = cx + x;
    ys[i] = cy + y - face.bend * scale * (1 - across * across);
  }
  const d = closedSpline(xs, ys);
  if (EYE_CACHE.size >= EYE_CACHE_SIZE) EYE_CACHE.clear();
  EYE_CACHE.set(key, d);
  return d;
}

export interface AccessoryPart {
  /** Drawn in a frame whose origin is a point of the outline and whose −y points away from the body. */
  d: string;
  /** "fill" parts are painted solid, "stroke" parts are outlines. */
  mode: "fill" | "stroke";
  width?: number;
  /** Where on the outline the part sits: the angle from the body centre. */
  at: number;
}

/** How far a part's origin sits inside the outline, so it grows out of the body rather than floating on it. */
export const ACCESSORY_SINK = 0.06;
/** Ears sit on the shoulders, not the top, so a wide or domed body cannot hide them. */
const EAR_ANGLE = 0.9;
const EAR = "M-0.18 -0.06a0.18 0.18 0 1 0 0.36 0a0.18 0.18 0 1 0 -0.36 0z";

/** Drawn behind the body, in body-radius units. */
export const ACCESSORIES: Readonly<Record<AvatarAccessoryV2, readonly AccessoryPart[]>> = {
  none: [],
  antenna: [
    { d: "M0 0.12 Q0.02 -0.16 0.17 -0.3", mode: "stroke", width: 0.07, at: UP },
    { d: "M0.19 -0.42a0.1 0.1 0 1 1 0 0.2a0.1 0.1 0 1 1 0 -0.2z", mode: "fill", at: UP },
  ],
  leaf: [
    { d: "M0 0.12 Q-0.02 -0.08 0.04 -0.16", mode: "stroke", width: 0.06, at: UP },
    { d: "M0.04 -0.16 C0.08 -0.36 0.3 -0.42 0.44 -0.36 C0.38 -0.18 0.2 -0.1 0.04 -0.16Z", mode: "fill", at: UP },
  ],
  halo: [{ d: "M-0.36 -0.22a0.36 0.085 0 1 0 0.72 0a0.36 0.085 0 1 0 -0.72 0z", mode: "stroke", width: 0.055, at: UP }],
  ears: [
    { d: EAR, mode: "fill", at: UP - EAR_ANGLE },
    { d: EAR, mode: "fill", at: UP + EAR_ANGLE },
  ],
};

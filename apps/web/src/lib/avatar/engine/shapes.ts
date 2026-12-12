// Body shapes as radial profiles r(θ): every shape is sampled at the same SAMPLES angles, so morphing
// between two shapes is a per-sample lerp of radii. All shapes are OwnBot's own analytic designs.
import type { AvatarShapeV2 } from "@ownbot/contracts";
import { TAU, lerp, r3 } from "./math";

export const SAMPLES = 72;
const COS = new Float64Array(SAMPLES);
const SIN = new Float64Array(SAMPLES);
for (let i = 0; i < SAMPLES; i++) {
  COS[i] = Math.cos((i / SAMPLES) * TAU);
  SIN[i] = Math.sin((i / SAMPLES) * TAU);
}

export type Profile = Float64Array;

/** Angle pointing up on screen (y grows downwards). */
export const UP = -Math.PI / 2;
export const DOWN = Math.PI / 2;

const superellipse = (c: number, s: number, n: number, ax: number, ay: number) =>
  (Math.abs(c / ax) ** n + Math.abs(s / ay) ** n) ** (-1 / n);

function angleBetween(a: number, b: number): number {
  let d = (a - b) % TAU;
  if (d < -Math.PI) d += TAU;
  if (d > Math.PI) d -= TAU;
  return Math.abs(d);
}

const bell = (distance: number, width: number) => Math.exp(-((distance / width) ** 2));

/** Samples `fn` and scales the result to the area of the unit circle, so every shape has the same visual mass. */
function profile(fn: (c: number, s: number, angle: number) => number): Profile {
  const radii = new Float64Array(SAMPLES);
  let area = 0;
  for (let i = 0; i < SAMPLES; i++) {
    radii[i] = fn(COS[i]!, SIN[i]!, (i / SAMPLES) * TAU);
    area += radii[i]! ** 2;
  }
  area *= (0.5 * TAU) / SAMPLES;
  const k = Math.sqrt(Math.PI / area);
  for (let i = 0; i < SAMPLES; i++) radii[i]! *= k;
  return radii;
}

export const SHAPES: Readonly<Record<AvatarShapeV2, Profile>> = {
  // Round dome, flat seat.
  bun: profile((c, s) => (s < 0 ? superellipse(c, s, 2.1, 1.1, 1.02) : superellipse(c, s, 5, 1.1, 0.8))),
  // Wide oval with a soft dent below.
  bean: profile((c, s, a) => superellipse(c, s, 2.2, 1.16, 0.9) * (1 - 0.1 * bell(angleBetween(a, DOWN), 0.5))),
  // Round with three bumps on top.
  tuft: profile(
    (_c, _s, a) =>
      1 +
      0.11 * bell(angleBetween(a, UP), 0.13) +
      0.08 * bell(angleBetween(a, UP - 0.4), 0.12) +
      0.08 * bell(angleBetween(a, UP + 0.4), 0.12),
  ),
  // Five soft lobes.
  petal: profile((_c, _s, a) => 1 + 0.075 * Math.cos(5 * (a - UP))),
  // Rounded diamond.
  gem: profile((c, s) => superellipse(c, s, 1.5, 1.14, 1.06)),
  // Boxy body, domed top.
  loaf: profile((c, s) => superellipse(c, s, 3.6, 1.1, 0.88) + 0.12 * Math.max(0, -s) ** 4),
  // Four soft points.
  spark: profile((_c, _s, a) => 0.84 + 0.2 * Math.abs(Math.cos(2 * a)) ** 2.2),
  // Lopsided and organic.
  blob: profile((_c, _s, a) => 1 + 0.07 * Math.cos(2 * a + 0.6) + 0.05 * Math.cos(3 * a - 1.1) + 0.03 * Math.cos(4 * a + 2)),
};

/** The circle a hatching avatar starts as (not user-selectable). */
export const CIRCLE: Profile = profile(() => 1);

/** Radius of a profile in any direction, interpolated between the two neighbouring samples. */
export function radiusAt(radii: Profile, angle: number): number {
  const u = (((angle / TAU) % 1) + 1) % 1;
  const x = u * SAMPLES;
  const i = Math.floor(x);
  return lerp(radii[i % SAMPLES]!, radii[(i + 1) % SAMPLES]!, x - i);
}

/** Per-sample lerp of two profiles. The same profile twice gives it back, so its cached path still applies. */
export function mixProfiles(a: Profile, b: Profile, amount: number): Profile {
  if (a === b) return a;
  const out = new Float64Array(SAMPLES);
  for (let i = 0; i < SAMPLES; i++) out[i] = lerp(a[i]!, b[i]!, amount);
  return out;
}

/** Most frames draw an unmorphed shape: its path is built once. */
const STATIC_PATHS = new Map<Profile, string>();

/** Closed Catmull-Rom spline through the profile points, as an SVG path in body-radius units. */
export function profilePath(radii: Profile): string {
  const cached = STATIC_PATHS.get(radii);
  if (cached !== undefined) return cached;
  const xs = new Float64Array(SAMPLES);
  const ys = new Float64Array(SAMPLES);
  for (let i = 0; i < SAMPLES; i++) {
    xs[i] = radii[i]! * COS[i]!;
    ys[i] = radii[i]! * SIN[i]!;
  }
  return closedSpline(xs, ys);
}

for (const radii of [...Object.values(SHAPES), CIRCLE]) STATIC_PATHS.set(radii, profilePath(radii));

export function closedSpline(xs: ArrayLike<number>, ys: ArrayLike<number>): string {
  const n = xs.length;
  let d = `M${r3(xs[0]!)} ${r3(ys[0]!)}`;
  for (let i = 0; i < n; i++) {
    const p0 = (i - 1 + n) % n;
    const p2 = (i + 1) % n;
    const p3 = (i + 2) % n;
    d +=
      `C${r3(xs[i]! + (xs[p2]! - xs[p0]!) / 6)} ${r3(ys[i]! + (ys[p2]! - ys[p0]!) / 6)} ` +
      `${r3(xs[p2]! - (xs[p3]! - xs[i]!) / 6)} ${r3(ys[p2]! - (ys[p3]! - ys[i]!) / 6)} ${r3(xs[p2]!)} ${r3(ys[p2]!)}`;
  }
  return `${d}Z`;
}

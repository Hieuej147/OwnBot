// Small numeric helpers for the avatar engine. Pure functions, no state.

export const TAU = Math.PI * 2;

export const clamp = (value: number, low = 0, high = 1) => (value < low ? low : value > high ? high : value);
export const lerp = (from: number, to: number, amount: number) => from + (to - from) * amount;

/** Symmetric S-curve with zero velocity and acceleration at both ends (Perlin's smootherstep). */
export const smootherstep = (u: number) => {
  const x = clamp(u);
  return x * x * x * (x * (x * 6 - 15) + 10);
};
export const easeOutCubic = (u: number) => 1 - (1 - clamp(u)) ** 3;
export const easeInCubic = (u: number) => clamp(u) ** 3;

/** sin wave of `period` seconds, in [-1, 1]. */
export const osc = (t: number, period: number, phase = 0) => Math.sin(TAU * (t / period + phase));

/** Position inside a loop of `period` seconds, in [0, 1). */
export const loop = (t: number, period: number) => {
  const u = (t / period) % 1;
  return u < 0 ? u + 1 : u;
};

/** A smooth 0 → 1 → 0 hump centred on `at` with half-width `width` (cosine window). */
export const hump = (u: number, at: number, width: number) => {
  const d = Math.abs(u - at) / width;
  return d >= 1 ? 0 : 0.5 + 0.5 * Math.cos(Math.PI * d);
};

/** Window that rises over [a, b] and falls over [c, d] (smootherstep edges). */
export const plateau = (u: number, a: number, b: number, c: number, d: number) =>
  smootherstep((u - a) / (b - a)) * (1 - smootherstep((u - c) / (d - c)));

/** Damped oscillation that settles on 1: 0 at u = 0, overshoots, then rests. */
export const spring = (u: number, wobbles: number, damping: number) =>
  u <= 0 ? 0 : 1 - Math.exp(-damping * u) * Math.cos(TAU * wobbles * u);

/** Damped shake around 0, starting at full amplitude. */
export const shake = (u: number, wobbles: number, damping: number) =>
  u <= 0 ? 0 : Math.exp(-damping * u) * Math.sin(TAU * wobbles * u);

/** Integer → [0, 1), deterministic (integer finaliser), so random-looking schedules stay pure. */
export function hash01(n: number): number {
  let x = Math.imul((n | 0) ^ 0x2c1b3c6d, 0x297a2d39);
  x ^= x >>> 15;
  x = Math.imul(x, 0x5bd1e995);
  x ^= x >>> 13;
  return (x >>> 0) / 4294967296;
}

/** Rounds for path strings: three decimals in body-radius units is under a pixel even at the xl size. */
export const r3 = (value: number) => Math.round(value * 1000) / 1000;

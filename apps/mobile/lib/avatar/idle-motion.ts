import { TAU } from "./math";

function hash01(n: number) {
  let x = Math.imul((n | 0) ^ 0x2c1b3c6d, 0x297a2d39);
  x ^= x >>> 15;
  x = Math.imul(x, 0x5bd1e995);
  return (x >>> 0) / 4294967296;
}

// Sample the web avatar's idle pose into keyframes for the native Animated driver.
const breathTime = Array.from({ length: 17 }, (_, index) => index / 16);
const breath = breathTime.map((time) => Math.sin(TAU * time));
export const breathing = {
  duration: 4_400, time: breathTime,
  width: breath.map((amount) => 1 - 0.012 * amount),
  height: breath.map((amount) => 1 + 0.02 * amount),
};

const blinkTime = [0];
const blinkScale = [1];
const slots = 8;
const slotSeconds = 3.6;
for (let index = 0; index < slots; index++) {
  const first = index * slotSeconds + 0.5 + hash01(index * 7 + 3) * 2.6;
  const blinks = hash01(index * 13 + 5) < 0.22 ? [first, first + 0.3] : [first];
  for (const at of blinks) {
    blinkTime.push(...[at, at + 0.064, at + 0.16].map((time) => time / (slots * slotSeconds)));
    blinkScale.push(1, 0.13, 1);
  }
}
blinkTime.push(1);
blinkScale.push(1);
export const blinking = { duration: slots * slotSeconds * 1_000, time: blinkTime, scale: blinkScale };

export const glancing = {
  duration: 14_000, time: [0, 0.175, 0.21, 0.31, 0.35, 0.675, 0.71, 0.81, 0.85, 1],
  shift: [0, 0, -0.05, -0.05, 0, 0, 0.05, 0.05, 0, 0],
};

import { ONE_SHOT_MS, type AvatarState } from "@ownbot/client-core";

/** Every avatar motion (client-core avatarMotion). Idle uses idle-motion.ts; the others pose the body here. */
export type LoadingMotion = AvatarState;

// Body poses. Hatch is also the opening pose: it starts at full size to match the native splash.
export const loadingMotions: Record<Exclude<LoadingMotion, "idle">, Pose> = {
  hatch: {
    duration: 680, loop: false, time: [0, 0.24, 0.52, 0.76, 1],
    width: [1, 1.04, 0.97, 1.01, 1], height: [1, 0.94, 1.06, 0.99, 1],
    lift: [0, 0, -0.1, 0, 0], rotation: ["0rad", "0rad", "0rad", "0rad", "0rad"],
  },
  thinking: {
    duration: 2800, loop: true, time: [0, 0.5, 1],
    width: [1, 1, 1], height: [1, 1, 1],
    lift: [0, 0, 0], rotation: ["-0.05rad", "-0.075rad", "-0.05rad"],
  },
  working: {
    duration: 1600, loop: true, time: [0, 0.25, 0.5, 0.75, 1],
    width: [1, 0.99, 1, 0.99, 1], height: [1, 1.01, 1, 1.01, 1],
    lift: [0, -0.04, 0, -0.04, 0], rotation: ["0rad", "0.03rad", "0rad", "-0.03rad", "0rad"],
  },
  "rate-limited": {
    duration: 2400, loop: true, time: [0, 0.5, 1],
    width: [1, 1, 1], height: [1, 1, 1],
    lift: [0, -0.02, 0], rotation: ["0rad", "0rad", "0rad"],
  },
  waiting: {
    duration: 2400, loop: true, time: [0, 0.25, 0.5, 0.75, 1],
    width: [1, 0.99, 1, 1.01, 1], height: [1, 1.015, 1, 0.985, 1],
    lift: [0, 0, 0, 0, 0], rotation: ["0.06rad", "0.072rad", "0.06rad", "0.048rad", "0.06rad"],
  },
  routine: {
    duration: 2400, loop: true, time: [0, 0.12, 0.3, 0.5, 1],
    width: [1, 1.06, 0.98, 1, 1], height: [1, 0.9, 1.05, 1, 1],
    lift: [0, 0, -0.2, 0, 0], rotation: ["0rad", "0rad", "0rad", "0rad", "0rad"],
  },
  handoff: {
    duration: 2600, loop: true, time: [0, 0.2, 0.6, 0.85, 1],
    width: [1, 0.99, 0.99, 1, 1], height: [1, 1.01, 1.01, 1, 1],
    lift: [0, 0, 0, 0, 0], rotation: ["0rad", "0.1rad", "0.1rad", "0rad", "0rad"],
  },
  failed: {
    duration: 540, loop: false, time: [0, 0.55, 1],
    width: [1, 1.085, 1.06], height: [1, 0.87, 0.9],
    lift: [0, 0.04, 0.03], rotation: ["0rad", "0.08rad", "0.05rad"],
  },
  done: {
    duration: ONE_SHOT_MS.done, loop: false, time: [0, 0.18, 0.44, 0.71, 1],
    width: [1, 1.08, 0.98, 1.05, 1], height: [1, 0.9, 1.06, 0.93, 1],
    lift: [0, 0, -0.3, 0, 0], rotation: ["0rad", "0rad", "0rad", "0rad", "0rad"],
  },
  // Doze: a slow, low breath with the eyes closed (bot-avatar.tsx).
  asleep: {
    duration: 4200, loop: true, time: [0, 0.5, 1],
    width: [1, 1.025, 1], height: [1, 0.965, 1],
    lift: [0.02, 0.04, 0.02], rotation: ["0.06rad", "0.07rad", "0.06rad"],
  },
  // Wiggle: a damped side-to-side rock, once.
  "new-message": {
    duration: ONE_SHOT_MS["new-message"], loop: false, time: [0, 0.2, 0.4, 0.6, 0.8, 1],
    width: [1, 1, 1, 1, 1, 1], height: [1, 1, 1, 1, 1, 1],
    lift: [0, 0, 0, 0, 0, 0], rotation: ["0rad", "0.14rad", "-0.11rad", "0.07rad", "-0.03rad", "0rad"],
  },
};

interface Pose {
  duration: number;
  loop: boolean;
  time: number[];
  width: number[];
  height: number[];
  lift: number[];
  rotation: string[];
}

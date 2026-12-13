export type LoadingMotion = "hatch" | "idle" | "waiting" | "failed" | "done";

// The opening pose starts at full size to match the native splash. The other
// poses use the lean, slump and hop of the web auth avatar.
export const loadingMotions = {
  hatch: {
    duration: 680, loop: false, time: [0, 0.24, 0.52, 0.76, 1],
    width: [1, 1.04, 0.97, 1.01, 1], height: [1, 0.94, 1.06, 0.99, 1],
    lift: [0, 0, -0.1, 0, 0], rotation: ["0rad", "0rad", "0rad", "0rad", "0rad"],
  },
  waiting: {
    duration: 2400, loop: true, time: [0, 0.25, 0.5, 0.75, 1],
    width: [1, 0.99, 1, 1.01, 1], height: [1, 1.015, 1, 0.985, 1],
    lift: [0, 0, 0, 0, 0], rotation: ["0.06rad", "0.072rad", "0.06rad", "0.048rad", "0.06rad"],
  },
  failed: {
    duration: 540, loop: false, time: [0, 0.55, 1],
    width: [1, 1.085, 1.06], height: [1, 0.87, 0.9],
    lift: [0, 0.04, 0.03], rotation: ["0rad", "0.08rad", "0.05rad"],
  },
  done: {
    duration: 800, loop: false, time: [0, 0.18, 0.44, 0.71, 1],
    width: [1, 1.08, 0.98, 1.05, 1], height: [1, 0.9, 1.06, 0.93, 1],
    lift: [0, 0, -0.3, 0, 0], rotation: ["0rad", "0rad", "0rad", "0rad", "0rad"],
  },
};

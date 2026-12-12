import { expect, test } from "vitest";
import { planLimit } from "./usage";

test.each([
  [0, 100, "normal"],
  [70, 30, "normal"],
  [70.6, 29, "warning"],
  [90, 10, "warning"],
  [91, 9, "critical"],
  [120, 0, "critical"],
])("shows %s%% used as %s%% remaining with %s tone", (used, remaining, tone) => {
  expect(planLimit(used)).toEqual({ remaining, tone });
});

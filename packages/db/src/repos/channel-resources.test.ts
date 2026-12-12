import { expect, test } from "vitest";
import { resourcesConflict } from "./channel-resources.ts";

test.each<{ left: string[]; right: string[]; conflict: boolean }>([
  { left: [], right: ["browser"], conflict: false },
  { left: ["host"], right: ["host", "browser", "workspace:/"], conflict: false },
  { left: ["none"], right: ["none", "browser", "workspace:/"], conflict: false },
  { left: ["browser"], right: ["browser"], conflict: true },
  { left: ["browser"], right: ["workspace:/"], conflict: false },
  { left: ["workspace:/docs"], right: ["workspace:/docs"], conflict: true },
  { left: ["workspace:/docs"], right: ["workspace:/docs/images"], conflict: true },
  { left: ["workspace:/docs"], right: ["workspace:/docs-old"], conflict: false },
  { left: ["workspace:/docs/a"], right: ["workspace:/docs/b"], conflict: false },
  { left: ["workspace:/"], right: ["workspace:/docs"], conflict: true },
  { left: ["workspace:/docs", "browser"], right: ["workspace:/other", "browser"], conflict: true },
])("checks conflicts between $left and $right", ({ left, right, conflict }) => {
  expect(resourcesConflict(left, right)).toBe(conflict);
  expect(resourcesConflict(right, left)).toBe(conflict);
});

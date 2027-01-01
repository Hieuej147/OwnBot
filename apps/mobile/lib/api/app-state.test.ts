import { expect, test } from "vitest";
import { isForegroundState } from "./app-state";

test("only a real background pauses live work; system overlays and start-up states do not", () => {
  expect(isForegroundState("background")).toBe(false);
  for (const state of ["active", "inactive", "unknown", null, undefined]) expect(isForegroundState(state), String(state)).toBe(true);
});

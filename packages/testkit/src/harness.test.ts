import { describe, expect, test } from "vitest";
import { scriptedRuntime } from "./harness.ts";

describe("scriptedRuntime", () => {
  test("next refuses to replace a script no run has played yet", () => {
    const scripted = scriptedRuntime();
    scripted.next(async () => {});
    expect(() => scripted.next(async () => {})).toThrow("the previous script was never played: no run took it");
  });
});

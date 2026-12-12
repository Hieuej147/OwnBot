import { describe, expect, test } from "vitest";
import { formatTokenCount, formatUsd, rangeFor } from "./format.ts";

describe("usage formatting", () => {
  test("rangeFor(7) includes seven UTC days through today", () => {
    expect(rangeFor(7, new Date("2026-10-15T23:45:00-07:00"))).toEqual({ from: "2026-10-10", to: "2026-10-16" });
  });

  test("formats token counts and USD amounts", () => {
    expect(formatTokenCount(12345)).toBe("12,345");
    expect(formatUsd(0.000012)).toBe("$0.000012");
    expect(formatUsd(null)).toBe("Unknown");
  });
});

import { describe, expect, test } from "vitest";
import { formatRelativeTime } from "./relative-time";

const NOW = Date.parse("2026-10-14T12:00:00Z");
const ago = (milliseconds: number) => new Date(NOW - milliseconds).toISOString();
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

describe("formatRelativeTime", () => {
  test("says now for the first minute, also for a timestamp slightly in the future", () => {
    expect(formatRelativeTime(ago(0), NOW)).toBe("now");
    expect(formatRelativeTime(ago(59 * SECOND), NOW)).toBe("now");
    expect(formatRelativeTime(ago(-5 * MINUTE), NOW)).toBe("now");
  });

  test("counts whole minutes, hours and days", () => {
    expect(formatRelativeTime(ago(MINUTE), NOW)).toBe("1m");
    expect(formatRelativeTime(ago(59 * MINUTE + 59 * SECOND), NOW)).toBe("59m");
    expect(formatRelativeTime(ago(HOUR), NOW)).toBe("1h");
    expect(formatRelativeTime(ago(23 * HOUR + 59 * MINUTE), NOW)).toBe("23h");
    expect(formatRelativeTime(ago(DAY), NOW)).toBe("1d");
    expect(formatRelativeTime(ago(6 * DAY + 23 * HOUR), NOW)).toBe("6d");
  });

  test("switches to a date after a week, with the year only for another year", () => {
    // Noon UTC keeps the local calendar day the same in every time zone from UTC-12 to UTC+11.
    expect(formatRelativeTime(ago(7 * DAY), NOW, "en-US")).toBe("Oct 7");
    expect(formatRelativeTime("2026-01-05T12:00:00Z", NOW, "en-US")).toBe("Jan 5");
    expect(formatRelativeTime("2025-12-31T12:00:00Z", NOW, "en-US")).toBe("Dec 31, 2025");
  });

  test("returns an empty string for text that is not a timestamp", () => {
    expect(formatRelativeTime("", NOW)).toBe("");
    expect(formatRelativeTime("yesterday", NOW)).toBe("");
  });
});

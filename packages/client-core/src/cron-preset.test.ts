import { describe, expect, test } from "vitest";
import { cronFromPreset, defaultPreset, describePreset, presetFromCron } from "./cron-preset.ts";

describe("routine schedule presets", () => {
  test.each([
    ["0 * * * *", "Every hour"],
    ["*/15 * * * *", "Every 15 minutes"],
    ["0 */2 * * *", "Every 2 hours"],
    ["0 0 */3 * *", "Every 3 days"],
    ["30 8 * * *", "Every day at 08:30"],
    ["0 9 * * 1-5", "Weekdays at 09:00"],
    ["0 18 * * 5", "Every Friday at 18:00"],
    ["15 7 1 * *", "Monthly on the 1st at 07:15"],
  ])("%s round-trips as %s", (cron, text) => {
    const preset = presetFromCron(cron);
    expect(describePreset(preset)).toBe(text);
    expect(cronFromPreset(preset)).toBe(cron);
  });

  test.each(["0 9 * 1 *", "5,35 * * * *", "0 9 1-7 * 1", "not cron"])("keeps %s as an exact advanced expression", (cron) => {
    const preset = presetFromCron(cron);
    expect(preset.freq).toBe("Advanced");
    expect(cronFromPreset(preset)).toBe(cron);
  });

  test("sunday written as 7 is shown as Sunday", () => {
    expect(describePreset(presetFromCron("0 9 * * 7"))).toBe("Every Sunday at 09:00");
  });

  test("new presets produce valid five-field crons", () => {
    expect(cronFromPreset(defaultPreset())).toBe("0 9 * * *");
    expect(cronFromPreset({ ...defaultPreset("Interval"), n: 10, unit: "minutes" })).toBe("*/10 * * * *");
    expect(cronFromPreset({ ...defaultPreset("Every week"), time: "21:05", weekday: 3 })).toBe("5 21 * * 3");
  });
});

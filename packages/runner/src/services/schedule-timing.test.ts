import { describe, expect, test, vi } from "vitest";
import { InvalidScheduleError, firstScheduleBoundary, nextRoutineRun, nextScheduleRun, resolveScheduleTriggers } from "./schedule-timing.ts";

const NEW_YORK = "America/New_York";
const cron = (expression: string, timezone = "UTC") => [{ type: "cron" as const, cron: expression, timezone }];

/** The routine's wake-ups from `from`, one after another, as the worker computes them. */
function wakeUps(expression: string, timezone: string, from: string, count: number): string[] {
  const times: string[] = [];
  let at = new Date(from);
  for (let i = 0; i < count; i++) {
    at = nextRoutineRun(expression, timezone, at, null)!;
    times.push(at.toISOString());
  }
  return times;
}

const gapsMinutes = (times: string[]) => times.slice(1).map((time, index) => (Date.parse(time) - Date.parse(times[index]!)) / 60_000);

describe("schedule timing", () => {
  test("startAt makes the first run land on the start time and later runs repeat from it", () => {
    const now = new Date("2026-01-01T00:00:00Z");
    const triggers = cron("*/45 * * * *");
    const first = nextRoutineRun("*/45 * * * *", "UTC", firstScheduleBoundary(now, "2026-01-01T10:45:00Z", triggers), triggers);
    expect(first?.toISOString()).toBe("2026-01-01T10:45:00.000Z");
    expect(firstScheduleBoundary(now, undefined, triggers)).toBe(now);
    expect(() => firstScheduleBoundary(now, "2025-12-31T00:00:00Z", triggers)).toThrow(InvalidScheduleError);
    expect(() => firstScheduleBoundary(now, "2026-01-02T00:00:00Z", [{ type: "once", runAt: "2026-01-03T00:00:00Z" }])).toThrow(InvalidScheduleError);
  });

  test("an every-3-days routine keeps its phase across month ends", () => {
    const anchor = new Date("2026-01-30T00:00:00Z");
    expect(nextRoutineRun("0 0 */3 * *", "UTC", anchor, null, anchor)?.toISOString()).toBe("2026-02-02T00:00:00.000Z");
  });

  test("a one-minute routine is valid and uneven intervals retain the previous fire as anchor", () => {
    const at = new Date("2026-01-01T00:45:00Z");
    expect(resolveScheduleTriggers(cron("* * * * *"), at)).toHaveLength(1);
    expect(nextRoutineRun("*/45 * * * *", "UTC", at, null, at)?.toISOString()).toBe("2026-01-01T01:30:00.000Z");
    expect(nextRoutineRun("*/45 * * * *", "UTC", new Date("2026-01-01T02:00:00Z"), null, at)?.toISOString()).toBe("2026-01-01T02:15:00.000Z");
  });
  test("computes a five-minute expression in its timezone", () => {
    expect(nextScheduleRun("*/5 * * * *", "Asia/Ho_Chi_Minh", new Date("2026-01-01T00:01:00Z")).toISOString()).toBe("2026-01-01T00:05:00.000Z");
  });
  test.each([["bad", "UTC"], ["0 * * * *", "Mars/Olympus"]])("rejects an expression that cannot run: %s %s", (expression, timezone) => {
    expect(() => nextScheduleRun(expression!, timezone!, new Date())).toThrow(InvalidScheduleError);
  });
  test.each([["* * * * *", "UTC"], ["45,47 8 * * *", "UTC"]])("refuses to save a too frequent schedule: %s %s", (expression, timezone) => {
    expect(() => resolveScheduleTriggers(cron(expression!, timezone!), new Date("2026-01-01T00:00:00Z"), 300_000)).toThrow(InvalidScheduleError);
    // Firing a stored one never re-validates it.
    expect(nextScheduleRun(expression!, timezone!, new Date("2026-01-01T00:00:00Z"))).toBeInstanceOf(Date);
  });
  test("resolves a relative delay separately from recurring schedules", () => {
    const now = new Date("2026-01-01T00:00:00Z");
    expect(() => resolveScheduleTriggers([{ type: "cron", cron: "*/15 * * * *", timezone: "UTC" }, { type: "delay", delaySeconds: 600 }], now)).toThrow(InvalidScheduleError);
    expect(() => resolveScheduleTriggers([...cron("0 9 * * *"), ...cron("0 18 * * *", "Asia/Bangkok")], now)).toThrow(InvalidScheduleError);
    const triggers = resolveScheduleTriggers([{ type: "delay", delaySeconds: 600 }], now);
    const first = nextRoutineRun("", "", now, triggers)!;
    expect(first.toISOString()).toBe("2026-01-01T00:10:00.000Z");
    expect(nextRoutineRun("", "", first, triggers)).toBeNull();
  });
  test("rejects recurring triggers that are individually valid but too close together", () => {
    expect(() => resolveScheduleTriggers([{ type: "cron", cron: "*/10 * * * *", timezone: "UTC" }, { type: "cron", cron: "3-59/10 * * * *", timezone: "UTC" }], new Date("2026-01-01T00:00:00Z"), 300_000)).toThrow(InvalidScheduleError);
  });
  test("uses the configured minimum interval when saving", async () => {
    vi.stubEnv("ROUTINE_MIN_INTERVAL_MINUTES", "10");
    vi.resetModules();
    try {
      const timing = await import("./schedule-timing.ts");
      expect(() => timing.resolveScheduleTriggers(cron("*/5 * * * *"), new Date("2026-01-01T00:00:00Z"))).toThrow(timing.InvalidScheduleError);
      expect(timing.resolveScheduleTriggers(cron("*/10 * * * *"), new Date("2026-01-01T00:00:00Z"))).toHaveLength(1);
      // A routine saved under the old floor still has its wake-ups.
      expect(timing.nextRoutineRun("*/5 * * * *", "UTC", new Date("2026-01-01T00:00:00Z"), null)!.toISOString()).toBe("2026-01-01T00:05:00.000Z");
    } finally { vi.unstubAllEnvs(); vi.resetModules(); }
  });

  describe("daylight saving time (America/New_York 2026)", () => {
    test("*/5 is valid and steps across the spring-forward gap without going back", () => {
      expect(resolveScheduleTriggers(cron("*/5 * * * *", NEW_YORK), new Date("2026-03-01T00:00:00Z"))).toHaveLength(1);
      // 01:55 EST is 06:55Z; the next local time that exists is 03:00 EDT, 07:00Z.
      const times = wakeUps("*/5 * * * *", NEW_YORK, "2026-03-08T06:45:00Z", 6);
      expect(times).toEqual(["06:50", "06:55", "07:00", "07:05", "07:10", "07:15"].map((time) => `2026-03-08T${time}:00.000Z`));
      expect(gapsMinutes(times).every((gap) => gap === 5)).toBe(true);
    });
    test("*/5 steps across the fall-back hour forward only, never closer than the floor", () => {
      const times = wakeUps("*/5 * * * *", NEW_YORK, "2026-11-01T05:45:00Z", 5);
      // croner does not repeat the 01:00-01:59 hour: 01:55 EDT (05:55Z) is followed by 02:00 EST (07:00Z).
      expect(times).toEqual(["05:50", "05:55", "07:00", "07:05", "07:10"].map((time) => `2026-11-01T${time}:00.000Z`));
      expect(gapsMinutes(times).every((gap) => gap >= 5)).toBe(true);
    });
    test("30 1 * * * runs once a local day on both transitions", () => {
      expect(resolveScheduleTriggers(cron("30 1 * * *", NEW_YORK), new Date("2026-03-01T00:00:00Z"))).toHaveLength(1);
      expect(wakeUps("30 1 * * *", NEW_YORK, "2026-03-07T12:00:00Z", 3)).toEqual(["2026-03-08T06:30:00.000Z", "2026-03-09T05:30:00.000Z", "2026-03-10T05:30:00.000Z"]);
      expect(wakeUps("30 1 * * *", NEW_YORK, "2026-10-31T12:00:00Z", 3)).toEqual(["2026-11-01T05:30:00.000Z", "2026-11-02T06:30:00.000Z", "2026-11-03T06:30:00.000Z"]);
    });
    test("the saving scan crosses transitions: a gap that only shrinks at spring-forward is refused", () => {
      // 01:58 and 03:00 are 62 minutes apart, except on the spring-forward day: 2 minutes (06:58Z, 07:00Z).
      // 14 a day: the 600 occurrences scanned from 2024-01-01 end before that year's transition.
      const expression = "0,10,20,30,40,50,58 1,3 * * *";
      const now = new Date("2026-01-01T00:00:00Z");
      expect(resolveScheduleTriggers(cron(expression, "UTC"), now)).toHaveLength(1);
      expect(() => resolveScheduleTriggers(cron(expression, NEW_YORK), now, 300_000)).toThrow(InvalidScheduleError);
    });
  });
});

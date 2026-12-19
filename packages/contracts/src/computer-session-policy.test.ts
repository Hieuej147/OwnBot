import { expect, test } from "vitest";
import { canAdmitComputerSession, parseComputerSessionLimit, type ComputerSessionLane } from "./computer-session-policy.ts";

const now = new Date(1_000_000);
const live = (lane: ComputerSessionLane, until = now.getTime() + 1) => ({ lane, leaseUntil: new Date(until) });

test("background work leaves a CLI slot for interactive work", () => {
  const sessions = [live("background"), live("background")];
  expect(canAdmitComputerSession("background", sessions, now, 3, true)).toBe(false);
  expect(canAdmitComputerSession("interactive", sessions, now, 3, true)).toBe(true);
  expect(canAdmitComputerSession("interactive", [...sessions, live("interactive")], now, 3, true)).toBe(false);
});

test("a one-slot computer lets either CLI lane use the slot and expiry returns it", () => {
  expect(canAdmitComputerSession("background", [], now, 1, true)).toBe(true);
  expect(canAdmitComputerSession("interactive", [live("background")], now, 1, true)).toBe(false);
  expect(canAdmitComputerSession("interactive", [live("background", now.getTime())], now, 1, true)).toBe(true);
});

test("operations use independent capacity and older computers admit one session in total", () => {
  const operations = Array.from({ length: 4 }, () => live("operation"));
  expect(canAdmitComputerSession("operation", operations, now, 3, true)).toBe(false);
  expect(canAdmitComputerSession("interactive", operations, now, 3, true)).toBe(true);
  expect(canAdmitComputerSession("operation", [live("interactive")], now, 3, true)).toBe(true);
  expect(canAdmitComputerSession("operation", [live("interactive")], now, 3, false)).toBe(false);
});

test("CLI capacity defaults to three and accepts only integers from one to eight", () => {
  expect(parseComputerSessionLimit(undefined)).toBe(3);
  expect(parseComputerSessionLimit("1")).toBe(1);
  expect(parseComputerSessionLimit("8")).toBe(8);
  for (const invalid of ["0", "9", "2.5", "two"]) expect(() => parseComputerSessionLimit(invalid)).toThrow();
});

import { expect, test } from "vitest";
import { channelCreateRoutine, channelDeleteRoutine, channelListRoutines, channelUpdateRoutine } from "./channel-routines.ts";

test("schedule creation requires one timing and accepts an explicit disabled setting", () => {
  const routine = { name: "  Review inventory ", instruction: "  Compare counts.  ", active: false };
  expect(channelCreateRoutine.inputSchema.parse({ ...routine, every: 3, unit: "hours" })).toMatchObject({
    name: "Review inventory", instruction: "Compare counts.", every: 3, unit: "hours", active: false,
  });
  for (const time of [{}, { every: 3 }, { every: 3, unit: "hours", delayMinutes: 8 }]) {
    expect(channelCreateRoutine.inputSchema.safeParse({ ...routine, ...time }).success).toBe(false);
  }
});

test("routine update can pause without replacing timing and delete requires a routine identifier", () => {
  const routineId = crypto.randomUUID();
  expect(channelUpdateRoutine.inputSchema.parse({ routineId, active: false })).toEqual({ routineId, active: false });
  expect(channelDeleteRoutine.inputSchema.safeParse({}).success).toBe(false);
  expect(channelListRoutines).toMatchObject({ intent: "read", recordsEffect: false });
});

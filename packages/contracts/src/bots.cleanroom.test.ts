import { expect, test } from "vitest";
import { BusyMessageModeSchema, DEFAULT_BUSY_MESSAGE_MODE, UpdateBotBodySchema } from "./bots.ts";

test("busy delivery choice round trips and can be reset to the host default", () => {
  for (const value of ["queue", "steer", null] as const) {
    expect(UpdateBotBodySchema.parse({ busyMessageMode: value })).toMatchObject({ busyMessageMode: value });
  }
  expect(BusyMessageModeSchema.safeParse("merge").success).toBe(false);
  expect(DEFAULT_BUSY_MESSAGE_MODE).toBe("steer");
});

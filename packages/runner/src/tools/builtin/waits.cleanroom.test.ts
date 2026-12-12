import { expect, test } from "vitest";
import { awaitEvent, closeWait, listWaits } from "./waits.ts";

test("wait tools preserve deferred visibility, note normalization and routine selection", () => {
  const routineId = crypto.randomUUID();
  expect(awaitEvent).toMatchObject({ name: "await_event", exposure: "deferred", intent: "write", recordsEffect: true });
  expect(awaitEvent.inputSchema.parse({ note: "  Recheck the count. ", routineId })).toEqual({ note: "Recheck the count.", routineId });
  expect(awaitEvent.inputSchema.safeParse({ note: "   " }).success).toBe(false);
  expect(awaitEvent.inputSchema.safeParse({ note: "Keep waiting", routineId: "invalid" }).success).toBe(false);
  expect(listWaits).toMatchObject({ name: "list_waits", exposure: "deferred", intent: "read" });
  expect(closeWait.inputSchema.safeParse({ waitId: "a note" }).success).toBe(false);
});

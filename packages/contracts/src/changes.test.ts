import { expect, test } from "vitest";
import { ChangeEventSchema } from "./changes.ts";

test("change events retain existing topics and accept a thread identifier only", () => {
  const id = crypto.randomUUID();
  for (const change of [{ topic: "bots" }, { topic: "channel", id }, { topic: "computer-activity", id }, { topic: "thread", id }]) {
    expect(ChangeEventSchema.parse(change)).toEqual(change);
  }
  for (const change of [{ topic: "thread" }, { topic: "thread", id: "invalid" }, { topic: "thread", id, text: "Private message" }]) {
    expect(ChangeEventSchema.safeParse(change).success).toBe(false);
  }
});

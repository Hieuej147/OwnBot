import { expect, test } from "vitest";
import { planProgress } from "./plan.js";

test("plan progress counts finished steps and leaves cancelled ones out", () => {
  expect(planProgress({ steps: [{ title: "Gom", status: "completed" }, { title: "Bỏ", status: "cancelled" }, { title: "Viết", status: "in_progress" }] })).toBe("1 of 2 done");
});

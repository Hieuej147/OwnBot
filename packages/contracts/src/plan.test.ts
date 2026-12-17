import { expect, test } from "vitest";
import { PLAN_MAX_STEPS, PLAN_STEP_TITLE_MAX_LENGTH, PlanActivitySchema, planFromEntries } from "./plan.ts";

test("provider statuses map to the plan statuses whatever their spelling", () => {
  expect(planFromEntries([
    { title: "Thu thập số liệu", status: "completed" },
    { title: "Dựng dàn ý", status: "inProgress" },
    { title: "Viết nội dung", status: "in_progress" },
    { title: "Xuất file", status: "pending" },
    { title: "Old idea", status: "canceled" },
  ])).toEqual({ steps: [
    { title: "Thu thập số liệu", status: "completed" },
    { title: "Dựng dàn ý", status: "in_progress" },
    { title: "Viết nội dung", status: "in_progress" },
    { title: "Xuất file", status: "pending" },
    { title: "Old idea", status: "cancelled" },
  ] });
});

test("entries without a title or a known status are left out, and nothing left is no plan", () => {
  expect(planFromEntries([{ title: "  ", status: "pending" }, { title: "Ship", status: "blocked" }, { title: 3, status: "pending" }])).toBeUndefined();
  expect(planFromEntries([])).toBeUndefined();
});

test("a provider list is bounded to what the contract accepts", () => {
  const plan = planFromEntries(Array.from({ length: PLAN_MAX_STEPS + 5 }, (_, index) => ({ title: `${"x".repeat(PLAN_STEP_TITLE_MAX_LENGTH)}${index}`, status: "pending" })));
  expect(plan?.steps).toHaveLength(PLAN_MAX_STEPS);
  expect(plan?.steps[0]!.title).toHaveLength(PLAN_STEP_TITLE_MAX_LENGTH);
  expect(PlanActivitySchema.safeParse(plan).success).toBe(true);
});

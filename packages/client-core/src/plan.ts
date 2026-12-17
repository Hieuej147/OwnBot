import type { PlanActivity } from "@ownbot/contracts";

/** "2 of 4 done": steps cancelled along the way are not counted as work left. */
export function planProgress(plan: PlanActivity): string {
  const counted = plan.steps.filter((step) => step.status !== "cancelled");
  return `${counted.filter((step) => step.status === "completed").length} of ${counted.length} done`;
}

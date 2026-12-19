import { z } from "zod";

/**
 * The steps an agent plans to take and how far it has got (AG-UI ACTIVITY_SNAPSHOT with
 * activityType "PLAN", the example the AG-UI activity docs give). Each update is a full snapshot
 * under the same messageId, which replaces the previous one; a plan has no deltas. Like every
 * activity it is shown to the person and never sent to the model.
 *
 * The CLI runner makes these from a provider's native plan or todo list; a remote agent may send
 * them itself.
 */
export const PLAN_ACTIVITY = "PLAN";

/** Claude Code's native todo tool: its input is the whole list, which the runner also shows as the plan. */
export const CLAUDE_TODO_TOOL = "TodoWrite";

export const PLAN_STEP_STATUSES = ["pending", "in_progress", "completed", "cancelled"] as const;
export type PlanStepStatus = (typeof PLAN_STEP_STATUSES)[number];

/** Most steps one plan holds; a longer list keeps its first steps. */
export const PLAN_MAX_STEPS = 50;
/** Longest step title, in characters; a longer one is cut. */
export const PLAN_STEP_TITLE_MAX_LENGTH = 500;

export const PlanStepSchema = z.object({
  title: z.string().min(1).max(PLAN_STEP_TITLE_MAX_LENGTH),
  status: z.enum(PLAN_STEP_STATUSES),
}).strict();
export type PlanStep = z.infer<typeof PlanStepSchema>;

export const PlanActivitySchema = z.object({
  steps: z.array(PlanStepSchema).min(1).max(PLAN_MAX_STEPS),
}).strict();
export type PlanActivity = z.infer<typeof PlanActivitySchema>;

/** Steps cancelled along the way do not count toward the total. */
export function planProgress(plan: PlanActivity): string {
  const counted = plan.steps.filter((step) => step.status !== "cancelled");
  return `${counted.filter((step) => step.status === "completed").length} of ${counted.length} done`;
}

/** Provider statuses, lower case without separators. */
const STATUS_ALIASES: Readonly<Record<string, PlanStepStatus>> = {
  pending: "pending",
  inprogress: "in_progress",
  completed: "completed",
  cancelled: "cancelled",
  canceled: "cancelled",
};

/**
 * A plan from a provider's own list: titles are trimmed and cut, statuses are matched without case
 * or separators ("inProgress", "in_progress"), and entries without a title or a known status are
 * left out. Undefined when nothing is left.
 */
export function planFromEntries(entries: readonly { title: unknown; status: unknown }[]): PlanActivity | undefined {
  const steps = entries.flatMap(({ title, status }) => {
    const text = typeof title === "string" ? title.trim().slice(0, PLAN_STEP_TITLE_MAX_LENGTH) : "";
    const known = typeof status === "string" ? STATUS_ALIASES[status.replace(/[\s_-]/g, "").toLowerCase()] : undefined;
    return text && known ? [{ title: text, status: known }] : [];
  }).slice(0, PLAN_MAX_STEPS);
  return steps.length ? { steps } : undefined;
}

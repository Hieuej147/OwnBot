// The plan layout follows shadcn/ui's Plan example, built from Trace with a TraceCollapsible.
import { useId } from "react";
import { IconCircle, IconCircleCheck, IconCircleDot, IconCircleX, IconRoute } from "@tabler/icons-react";
import { PlanActivitySchema, type PlanActivity, type PlanStepStatus } from "@ownbot/contracts";
import { Trace, TraceCollapsible, TraceCollapsibleContent, TraceCollapsibleTrigger, TraceDescription, TraceIcon, TraceLine, TraceTitle } from "../ui/trace";

const STATUS_ICON: Record<PlanStepStatus, typeof IconCircle> = {
  completed: IconCircleCheck,
  in_progress: IconCircleDot,
  pending: IconCircle,
  cancelled: IconCircleX,
};
const STATUS_LABEL: Record<PlanStepStatus, string> = { completed: "Done", in_progress: "In progress", pending: "To do", cancelled: "Cancelled" };

/** "2 of 4 done": steps cancelled along the way are not counted as work left. */
export function planProgress(plan: PlanActivity): string {
  const counted = plan.steps.filter((step) => step.status !== "cancelled");
  return `${counted.filter((step) => step.status === "completed").length} of ${counted.length} done`;
}

/** The steps a bot plans and how far it has got; `running` animates the step in progress. */
export function PlanCard({ plan, running }: { plan: PlanActivity; running: boolean }) {
  const triggerId = useId();
  return (
    <Trace className="max-w-full text-sm" data-plan="">
      <TraceCollapsible defaultOpen>
        <TraceLine status={running && plan.steps.some((step) => step.status === "in_progress") ? "running" : undefined}>
          <TraceIcon><IconRoute /></TraceIcon>
          <TraceCollapsibleTrigger id={triggerId}>
            <TraceTitle>Plan</TraceTitle>
            <TraceDescription className="shrink-0 text-xs" data-plan-progress="">{planProgress(plan)}</TraceDescription>
          </TraceCollapsibleTrigger>
        </TraceLine>
        <TraceCollapsibleContent role="region" aria-labelledby={triggerId} className="mt-2 border-l border-border pl-4">
          <ol aria-label="Plan steps" className="flex flex-col gap-1.5">
            {plan.steps.map((step, index) => {
              const Icon = STATUS_ICON[step.status];
              return (
                <li key={index} data-plan-step={step.status}>
                  <TraceLine status={step.status === "pending" ? "pending" : running && step.status === "in_progress" ? "running" : undefined}
                    className={step.status === "in_progress" ? "text-foreground" : step.status === "cancelled" ? "line-through" : undefined}>
                    <TraceIcon><Icon aria-label={STATUS_LABEL[step.status]} /></TraceIcon>
                    <span className="min-w-0 break-words">{step.title}</span>
                  </TraceLine>
                </li>
              );
            })}
          </ol>
        </TraceCollapsibleContent>
      </TraceCollapsible>
    </Trace>
  );
}

/** A plan data part of a chat message (agui-activity/PLAN); anything malformed shows nothing. */
export function PlanPart({ data, running }: { data: unknown; running: boolean }) {
  const plan = PlanActivitySchema.safeParse(data);
  return plan.success ? <PlanCard plan={plan.data} running={running} /> : null;
}

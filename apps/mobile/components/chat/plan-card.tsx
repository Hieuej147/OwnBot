import { memo, useState } from "react";
import { Pressable, View } from "react-native";
import { Text } from "../shared/text";
import { planProgress } from "@ownbot/client-core";
import type { PlanActivity, PlanStepStatus } from "@ownbot/contracts";
import { Icon, type IconName } from "../shared/icon";

const STATUS: Record<PlanStepStatus, { icon: IconName; label: string; color: string; text: string }> = {
  completed: { icon: "circleCheck", label: "Done", color: "text-done", text: "text-muted-foreground" },
  in_progress: { icon: "circleDot", label: "In progress", color: "text-working", text: "font-medium text-foreground" },
  pending: { icon: "circle", label: "To do", color: "text-muted-foreground", text: "text-foreground" },
  cancelled: { icon: "circleX", label: "Cancelled", color: "text-muted-foreground", text: "text-muted-foreground line-through" },
};

/** The steps a bot plans and how far it has got, open until the person folds it. */
export const PlanCard = memo(function PlanCard({ plan }: { plan: PlanActivity }) {
  const [open, setOpen] = useState(true);
  const progress = planProgress(plan);
  return <View testID="plan-card" className="overflow-hidden rounded-2xl border border-border bg-card">
    <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }} accessibilityLabel={`Plan, ${progress}`}
      onPress={() => setOpen(!open)} className="min-h-12 flex-row items-center gap-2.5 px-4 py-2.5 active:bg-muted">
      <Icon name="route" size={18} className="text-muted-foreground" />
      <Text className="flex-1 font-semibold text-foreground">Plan</Text>
      <Text testID="plan-progress" className="text-sm text-muted-foreground">{progress}</Text>
      <Icon name={open ? "up" : "down"} size={16} className="text-muted-foreground" />
    </Pressable>
    {open && <View accessibilityRole="list" className="gap-2.5 border-t border-border px-4 pb-3.5 pt-3">
      {plan.steps.map((step, index) => {
        const status = STATUS[step.status];
        return <View key={index} testID={`plan-step-${step.status}`} accessibilityLabel={`${status.label}: ${step.title}`}
          className="flex-row items-start gap-2.5">
          <Icon name={status.icon} size={18} className={status.color} />
          <Text className={`flex-1 ${status.text}`}>{step.title}</Text>
        </View>;
      })}
    </View>}
  </View>;
});

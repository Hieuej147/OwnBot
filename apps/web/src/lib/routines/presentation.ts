import type { RoutinePauseReason, RoutineRun, Schedule, ScheduleFire, ScheduleTrigger } from "@ownbot/contracts";
import { describePreset, presetFromCron } from "./cron-preset";
import { ApiError } from "../../api/client";

/** Matches rakazo core/cron.ts presets; advanced expressions keep their exact fields. */
export function cronSummary(cron: string): string {
  const [m, h, day, month, weekday] = cron.trim().split(/\s+/);
  if (day === "*" && month === "*" && weekday === "*") {
    if (h === "*" && /^\*\/\d+$/.test(m!)) return `Every ${m!.slice(2)} minutes`;
    if (m === "0" && h === "*") return "Every hour";
    if (m === "0" && /^\*\/\d+$/.test(h!)) return `Every ${h!.slice(2)} hours`;
  }
  if (/^\d+$/.test(m!) && /^\d+$/.test(h!) && month === "*") {
    const time = `${h!.padStart(2, "0")}:${m!.padStart(2, "0")}`;
    if (day === "*" && weekday === "*") return `Every day at ${time}`;
    if (day === "*" && weekday === "1-5") return `Weekdays at ${time}`;
    if (day === "*" && /^[0-7]$/.test(weekday!)) return `Every ${["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][Number(weekday) % 7]} at ${time}`;
    if (day === "1" && weekday === "*") return `Monthly on the 1st at ${time}`;
  }
  const names = ["minute", "hour", "day", "month", "weekday"];
  return cron.split(/\s+/).map((value, i) => `${names[i]} ${value}`).join(", ");
}
export const triggerSummary = (trigger: ScheduleTrigger) => trigger.type === "cron" ? `${cronSummary(trigger.cron)} (${trigger.timezone})` : `Once: ${new Date(trigger.runAt).toLocaleString()}`;
/** A routine's triggers in one line, after rakazo routineTriggerSummary; the zone is said once. */
export function routineSummary(routine: Schedule): string {
  const crons = routine.triggers.filter((trigger) => trigger.type === "cron");
  const parts = routine.triggers.map((trigger) => trigger.type === "cron" ? describePreset(presetFromCron(trigger.cron)) : triggerSummary(trigger));
  if (routine.webhookEnabled) parts.push("Webhook");
  if (routine.githubEnabled) parts.push("Git event");
  if (routine.messageProvider) parts.push(routine.messageProvider === "slack" ? "Slack message" : "Teams message");
  const zones = new Set(crons.map((trigger) => trigger.timezone));
  const text = parts.length ? parts.join(" · ") : "No trigger";
  return zones.size === 1 ? `${text} (${[...zones][0]})` : text;
}
export const fireStatus = (fire: ScheduleFire) => `${fire.runStatus ?? fire.status}${fire.reason ? `: ${fire.reason}` : ""}`;
export const routinePauseText: Record<RoutinePauseReason, string> = {
  access_revoked: "Paused because the creator lost access to this bot.",
  bot_archived: "Paused because the bot was archived.",
  thread_archived: "Paused because the target thread was archived.",
  invalid_schedule: "Paused because the schedule is invalid.",
  disabled: "Paused.",
};
export function routineError(error: unknown): string {
  const body = error instanceof ApiError ? error.body as { error?: string; reason?: string } | null : null;
  if (body?.reason === "too_frequent") return "Triggers are too frequent or too close together. Increase the interval.";
  const messages: Record<string, string> = {
    forbidden: "Only host owners and admins can configure webhook triggers.",
    invalid_schedule: "Invalid cron, timezone, or run time. Check each trigger and use a future time.",
    invalid_body: "Check the required fields and trigger values.",
    schedule_limit: "Routine limit reached. Disable another routine before enabling or creating one.",
    schedule_pending: "Wait for pending fires before changing the target thread.",
    not_found: "The routine or target thread is no longer available.",
    duplicate_name: "This bot already has a routine with this name. Choose another name.",
  };
  return messages[body?.error ?? ""] ?? "Could not save the routine. Please try again.";
}

/** A run's outcome in words: its status, "No reply" for a silent run, and a start more than a minute late. */
export function runOutcome(run: RoutineRun): string {
  const status = run.reply === "No reply" ? "No reply" : run.status === "completed" ? "Replied" : run.status.charAt(0).toUpperCase() + run.status.slice(1);
  const late = run.delayMs !== null && run.delayMs >= 60_000 ? ` · started ${Math.round(run.delayMs / 60_000)} min late` : "";
  return status + late;
}

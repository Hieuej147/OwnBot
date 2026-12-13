import { cronFromPreset, defaultPreset, presetFromCron, type CronPreset } from "@ownbot/client-core";
import type { CreateScheduleBody, MessagingProvider, RunStatus, Schedule, ThinkingLevel, UpdateScheduleBody } from "@ownbot/contracts";

export type RoutineForm = {
  name: string; prompt: string; modelId: string; thinking: ThinkingLevel | ""; notify: boolean;
  schedules: readonly CronPreset[];
  /** Null follows the account's time zone. */
  timezone: string | null;
  webhook: boolean; github: boolean; messageProvider: MessagingProvider | "";
};

/** Timing made in a chat as a one-time reminder, or kept in several time zones, cannot be edited as presets. */
export function fixedTiming(routine: Schedule | undefined): "once" | "zones" | undefined {
  if (routine?.triggers.some(({ type }) => type === "once")) return "once";
  const zones = new Set(routine?.triggers.flatMap((trigger) => trigger.type === "cron" ? [trigger.timezone] : []));
  return zones.size > 1 ? "zones" : undefined;
}

export function routineForm(routine?: Schedule): RoutineForm {
  if (!routine) return { name: "", prompt: "", modelId: "", thinking: "", notify: true, schedules: [defaultPreset()], timezone: null,
    webhook: false, github: false, messageProvider: "" };
  return {
    name: routine.name, prompt: routine.prompt, modelId: routine.modelId ?? "", thinking: routine.thinkingLevel ?? "", notify: routine.notify,
    schedules: routine.triggers.flatMap((trigger) => trigger.type === "cron" ? [presetFromCron(trigger.cron)] : []), timezone: routine.timezone,
    webhook: routine.webhookEnabled, github: routine.githubEnabled, messageProvider: routine.messageProvider ?? "",
  };
}

export function routineFormProblem(form: RoutineForm, routine?: Schedule): string | undefined {
  if (!form.name.trim()) return "Give the routine a name.";
  if (!form.prompt.trim()) return "Write what the bot should do.";
  if (!fixedTiming(routine) && !form.schedules.length && !form.webhook && !form.github && !form.messageProvider) return "Add a schedule so the routine can run.";
  for (const preset of form.schedules) {
    if (preset.freq === "Interval" && !(Number.isInteger(preset.n) && preset.n > 0)) return "Enter a whole number for how often it runs.";
    if (preset.freq === "Advanced" && preset.cron.trim().split(/\s+/).length !== 5) return "A cron expression has five fields, such as 0 9 * * 1.";
  }
  return undefined;
}

function shared(form: RoutineForm) {
  return { name: form.name.trim(), prompt: form.prompt.trim(), modelId: form.modelId.trim() || null, thinkingLevel: form.thinking || null };
}

export function createRoutineBody(form: RoutineForm, target: { botId: string; channelId?: string | undefined }): CreateScheduleBody {
  return {
    ...shared(form), botId: target.botId, ...(target.channelId ? { channelId: target.channelId } : {}), crons: form.schedules.map(cronFromPreset),
    ...(form.timezone ? { timezone: form.timezone } : {}), ...(form.notify ? {} : { notify: false }),
    ...(form.webhook ? { webhookEnabled: true } : {}), ...(form.github ? { githubEnabled: true } : {}),
    ...(form.messageProvider ? { messageProvider: form.messageProvider } : {}),
  };
}

/** Only what changed, so an edit on the phone never rewrites timing or triggers it does not show. */
export function routinePatch(routine: Schedule, form: RoutineForm, accountTimezone: string): UpdateScheduleBody {
  const before = routineForm(routine);
  const old = shared(before);
  const next = shared(form);
  const changed = (Object.keys(next) as (keyof typeof next)[]).filter((key) => next[key] !== old[key]);
  const crons = form.schedules.map(cronFromPreset);
  const timing = !fixedTiming(routine) && (JSON.stringify(crons) !== JSON.stringify(before.schedules.map(cronFromPreset)) || form.timezone !== before.timezone);
  return {
    ...Object.fromEntries(changed.map((key) => [key, next[key]])),
    ...(timing ? { crons, timezone: form.timezone ?? accountTimezone } : {}),
    ...(form.notify !== before.notify ? { notify: form.notify } : {}), ...(form.webhook !== before.webhook ? { webhookEnabled: form.webhook } : {}),
    ...(form.github !== before.github ? { githubEnabled: form.github } : {}),
    ...(form.messageProvider !== before.messageProvider ? { messageProvider: form.messageProvider || null } : {}),
  };
}

const ended: ReadonlySet<RunStatus> = new Set(["completed", "failed", "cancelled"]);

/** How soon to ask for the runs again: only while one of them can still change. */
export function runsPollMs(pages: readonly { runs: readonly { status: RunStatus }[] }[] | undefined): number | false {
  return pages?.some((page) => page.runs.some(({ status }) => !ended.has(status))) ? 3_000 : false;
}

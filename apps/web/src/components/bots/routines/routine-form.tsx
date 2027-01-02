import NotificationTargets from "./notification-targets";
import { useId, useState, type ReactNode } from "react";
import { IconAdjustmentsHorizontal, IconClock, IconGitBranch, IconMessage, IconPlus, IconWorld, IconX } from "@tabler/icons-react";
import { TASK_CHECK_IN_PROMPT, ThinkingLevelSchema, type Schedule, type MessagingProvider, type ThinkingLevel } from "@ownbot/contracts";
import type { Thread } from "../../../api/threads";
import { createRoutine, updateRoutine } from "../../../api/routines";
import { useAccountTimezone } from "../../../lib/routines/account-timezone";
import { Button } from "../../ui/button";
import { Input, fieldClassName } from "../../ui/input";
import { Select } from "../../ui/select";
import { routineError } from "../../../lib/routines/routine-error";
import { PRESET_FREQS, WEEKDAY_NAMES, cronFromPreset, defaultPreset, describePreset, presetFromCron, type CronPreset, type IntervalUnit, type PresetFreq } from "@ownbot/client-core";
import { useBotList } from "../../../lib/bots/queries";
import { useOwnerModelLabel } from "../../../lib/providers/queries";
import { useDraftState } from "../../account/draft-guard";

type Draft = CronPreset & { key: number };
const zones = ["UTC", ...Intl.supportedValuesOf("timeZone")];
const PROVIDER_NAMES: Record<MessagingProvider, string> = { slack: "Slack", teams: "Microsoft Teams" };

/**
 * The routine editor, laid out after rakazo RoutineEditor: name and instruction, then "When to run"
 * as one card per trigger added from a single Add trigger menu (schedule presets, message, Git event,
 * webhook), with timezone, target thread, model and thinking under Advanced.
 */
/** `channelId`: a group routine, which posts to that group for `botId` instead of running in a thread. */
export default function RoutineForm({ botId, routine, initial, threads, channelId, member = false, onSaved, onCancel }: { botId: string; routine?: Schedule; initial?: { name: string; prompt: string }; threads: Thread[]; channelId?: string; member?: boolean; onSaved: () => Promise<void>; onCancel: () => void }) {
  const id = useId();
  const bot = useBotList().data?.find(({ id }) => id === botId);
  const ownerModel = useOwnerModelLabel(bot?.runtime.kind === "cli" ? bot.runtime.provider : null, bot?.memberPrivate === true);
  const [name, setName] = useState(routine?.name ?? initial?.name ?? "Routine");
  const [prompt, setPrompt] = useState(routine?.prompt ?? initial?.prompt ?? "");
  const [target, setTarget] = useState(routine?.threadId ?? "");
  const [model, setModel] = useState(routine?.modelId ?? "");
  const [thinking, setThinking] = useState(routine?.thinkingLevel ?? "");
  const [webhook, setWebhook] = useState(routine?.webhookEnabled ?? false);
  const [github, setGithub] = useState(routine?.githubEnabled ?? false);
  const [messageProvider, setMessageProvider] = useState<MessagingProvider | null>(routine?.messageProvider ?? null);
  const [notify, setNotify] = useState(routine?.notify ?? true);
  const [notificationBindingIds, setNotificationBindingIds] = useState(routine?.notificationBindingIds ?? []);
  const oneShot = routine?.triggers.some((trigger) => trigger.type === "once") ?? false;
  const legacyTiming = new Set(routine?.triggers.filter((trigger) => trigger.type === "cron").map((trigger) => trigger.timezone)).size > 1;
  const readOnlyTiming = oneShot || legacyTiming;
  // A new routine runs in the account's time zone (rakazo) unless the person picks another.
  const account = useAccountTimezone();
  const [zoneChoice, setTimezone] = useState<string | null>(routine?.timezone ?? null);
  const timezone = zoneChoice ?? account.data ?? "UTC";
  // Optional first run of a repeating schedule; later runs repeat from it (rakazo startAt).
  const [startAt, setStartAt] = useState("");
  const [schedules, setSchedules] = useState<Draft[]>(() => routine ? routine.triggers.flatMap((trigger, key) => trigger.type === "cron" ? [{ ...presetFromCron(trigger.cron), key }] : []) : [{ ...defaultPreset(), key: 0 }]);
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const crons = schedules.map(cronFromPreset);
  const serialized = JSON.stringify({ name, prompt, target, model, thinking, webhook, github, messageProvider, notify, notificationBindingIds, crons, zoneChoice, startAt });
  const [saved, setSaved] = useState(serialized);
  const clearDraft = useDraftState(serialized !== saved, busy);
  const hasTriggers = (readOnlyTiming ? true : schedules.length > 0) || webhook || github || messageProvider !== null;
  const change = (key: number, fields: Partial<CronPreset>) => setSchedules((old) => old.map((item) => item.key === key ? { ...item, ...fields } : item));
  const addSchedule = (freq: PresetFreq) => { setSchedules((old) => [...old, { ...defaultPreset(freq), key: Math.max(-1, ...old.map((item) => item.key)) + 1 }]); setAdding(false); };
  function label(title: string, suffix: string, child: ReactNode) { return <div className="grid gap-1"><label htmlFor={`${id}-${suffix}`} className="text-xs text-muted-foreground">{title}</label>{child}</div>; }
  async function save() {
    setBusy(true); setError(null);
    try {
      const fields = { name, prompt, ...(ownerModel.label === undefined && !ownerModel.loading ? { modelId: model.trim() || null } : {}), thinkingLevel: thinking ? thinking as ThinkingLevel : null, webhookEnabled: webhook, githubEnabled: github, ...(notify !== (routine?.notify ?? true) ? { notify } : {}), ...(JSON.stringify(notificationBindingIds) !== JSON.stringify(routine?.notificationBindingIds ?? []) ? { notificationBindingIds } : {}), ...(messageProvider !== (routine?.messageProvider ?? null) ? { messageProvider } : {}) };
      const start = startAt && crons.length > 0 ? { startAt: new Date(startAt).toISOString() } : {};
      if (routine) {
        const entries = crons.map((cron) => ({ type: "cron" as const, cron, timezone }));
        const timingChanged = JSON.stringify(entries) !== JSON.stringify(routine.triggers) || startAt !== "";
        await updateRoutine(routine.id, { ...fields, ...(!readOnlyTiming && timingChanged ? { crons, timezone, ...start } : {}), ...(target !== routine.threadId ? { threadId: target || null } : {}) });
      }
      else await createRoutine({ ...fields, crons, ...(zoneChoice ? { timezone: zoneChoice } : {}), ...start, botId, ...(channelId ? { channelId } : target ? { threadId: target } : {}) });
      setSaved(serialized); clearDraft(); await onSaved();
    } catch (error) { setError(routineError(error)); }
    finally { setBusy(false); }
  }
  const card = (icon: ReactNode, title: string, remove: () => void, body?: ReactNode, key?: number) => <div key={key} className="grid gap-2 rounded-xl border border-border p-3">
    <div className="flex items-center gap-2 text-sm font-medium">{icon}<span className="min-w-0 flex-1">{title}</span><Button variant="ghost" size="sm" aria-label={`Remove ${title}`} onClick={remove}><IconX className="size-4" /></Button></div>
    {body}
  </div>;
  return <form className="grid gap-4 rounded-xl border border-border p-3" aria-label={routine ? "Edit routine" : "Create routine"} onSubmit={(event) => { event.preventDefault(); void save(); }}>
    <fieldset disabled={busy} className="grid min-w-0 gap-4">
      {label("Name", "name", <Input id={`${id}-name`} required maxLength={200} value={name} onChange={(e) => setName(e.target.value)} />)}
      {label("Instruction", "prompt", <textarea id={`${id}-prompt`} required maxLength={16384} placeholder="What should the bot do each time this runs?" className={`${fieldClassName} min-h-24 py-2`} value={prompt} onChange={(e) => setPrompt(e.target.value)} />)}

      {!channelId && !prompt.trim() && <Button type="button" variant="outline" size="sm" className="justify-self-start"
        onClick={() => setPrompt(TASK_CHECK_IN_PROMPT)}>Use task check-in prompt</Button>}

      <section aria-label="When to run" className="grid gap-2">
        <div className="flex items-baseline gap-2 text-sm"><span className="font-medium">When to run</span>{!readOnlyTiming && schedules.length > 0 && <span className="text-xs text-muted-foreground">{timezone}</span>}</div>
        {readOnlyTiming && <p className="rounded-xl border border-border p-3 text-xs">{legacyTiming ? "This legacy routine has multiple timezones. Recreate it with one timezone to change its timing." : `One-shot created in chat: ${routine?.nextRunAt ? new Date(routine.nextRunAt).toLocaleString() : "Finished"}. Create a new reminder in chat to change its time.`}</p>}
        {!readOnlyTiming && schedules.map((item, index) => card(<IconClock className="size-4 text-muted-foreground" />, `Schedule ${index + 1}`, () => setSchedules((old) => old.filter((other) => other.key !== item.key)), <ScheduleFields prefix={`${id}-s${item.key}`} index={index} preset={item} onChange={(fields) => change(item.key, fields)} />, item.key))}
        {github && card(<IconGitBranch className="size-4 text-muted-foreground" />, "Git event", () => setGithub(false), <p className="text-xs text-muted-foreground">Runs on a signed GitHub delivery to this bot. Set up its URL and secret in the Webhook tab.</p>)}
        {webhook && card(<IconWorld className="size-4 text-muted-foreground" />, "Webhook", () => setWebhook(false), <p className="text-xs text-muted-foreground">Runs on a signed webhook delivery to this bot. Set up its URL and secret in the Webhook tab.</p>)}
        {messageProvider && card(<IconMessage className="size-4 text-muted-foreground" />, `${PROVIDER_NAMES[messageProvider]} message`, () => setMessageProvider(null), <p className="text-xs text-muted-foreground">Runs when this bot receives a verified message from an allowed sender (Messaging settings).</p>)}
        {(webhook || github) && <p className="text-xs text-muted-foreground">Webhook and Git event runs use the bot's model and thinking settings.</p>}
        <div className="grid gap-1">
          <Button variant="outline" aria-expanded={adding} onClick={() => setAdding((open) => !open)}><IconPlus className="size-4" />Add trigger</Button>
          {adding && <div role="menu" aria-label="Add trigger" className="grid gap-1 rounded-xl border border-border p-1.5">
            {!readOnlyTiming && <>
              <p className="px-2 pt-1 text-xs text-muted-foreground">On a schedule</p>
              {PRESET_FREQS.map((freq) => <MenuItem key={freq} disabled={schedules.length >= 20} onClick={() => addSchedule(freq)} icon={<IconClock className="size-4" />}>{freq === "Advanced" ? "Custom cron" : freq}</MenuItem>)}
            </>}
            {!member && <><MenuItem disabled={messageProvider === "slack"} onClick={() => { setMessageProvider("slack"); setAdding(false); }} icon={<IconMessage className="size-4" />}>Slack message</MenuItem>
            <MenuItem disabled={messageProvider === "teams"} onClick={() => { setMessageProvider("teams"); setAdding(false); }} icon={<IconMessage className="size-4" />}>Teams message</MenuItem>
            <MenuItem disabled={github} onClick={() => { setGithub(true); setAdding(false); }} icon={<IconGitBranch className="size-4" />}>Git event</MenuItem>
            <MenuItem disabled={webhook} onClick={() => { setWebhook(true); setAdding(false); }} icon={<IconWorld className="size-4" />}>Webhook</MenuItem></>}
          </div>}
        </div>
        {!hasTriggers && <p className="text-xs text-muted-foreground">{member ? "Add a schedule to run this routine." : "Add a schedule, webhook, Git event, or message trigger to run this routine."}</p>}
        <p className="text-xs text-muted-foreground">Create one-shot reminders and delays in chat.</p>
      </section>

      <details className="group rounded-xl border border-border p-3">
        <summary className="flex cursor-pointer list-none items-center gap-2 text-sm"><IconAdjustmentsHorizontal className="size-4 text-muted-foreground" />Advanced<span className="ml-auto text-xs text-muted-foreground">{[!readOnlyTiming && schedules.length > 0 ? timezone : null, ownerModel.label ?? (model.trim() || null), thinking || null].filter(Boolean).join(" · ")}</span></summary>
        <div className="mt-3 grid gap-3">
          {!readOnlyTiming && schedules.length > 0 && label("First run (optional, your local time)", "start", <Input id={`${id}-start`} type="datetime-local" value={startAt} onChange={(e) => setStartAt(e.target.value)} />)}
          {!readOnlyTiming && label("Timezone", "zone", <Select id={`${id}-zone`} value={timezone} onChange={(e) => setTimezone(e.target.value)}>{[...new Set([timezone, ...zones])].map((zone) => <option key={zone}>{zone}</option>)}</Select>)}
          {!channelId && !routine?.channelId && label("Target thread", "thread", <Select id={`${id}-thread`} value={target} onChange={(e) => setTarget(e.target.value)}><option value="">New thread for this routine</option>{threads.map((thread) => <option key={thread.id} value={thread.id}>{thread.title ?? "Untitled thread"}</option>)}</Select>)}
          {ownerModel.label !== undefined ? <p className="text-xs text-muted-foreground">Model chosen by the host owner: {ownerModel.label}</p>
            : !ownerModel.loading && label("Model override", "model", <Input id={`${id}-model`} maxLength={200} placeholder="Bot default" value={model} onChange={(e) => setModel(e.target.value)} />)}
          {label("Thinking level", "thinking", <Select id={`${id}-thinking`} value={thinking} onChange={(e) => setThinking(e.target.value as typeof thinking)}><option value="">Bot default</option>{ThinkingLevelSchema.options.map((level) => <option key={level}>{level}</option>)}</Select>)}
          <p className="text-xs text-muted-foreground">Overrides apply to scheduled runs. Message runs use an override only when all matched routines agree on the same explicit model and thinking level.</p>
        </div>
      </details>

      <label className="flex gap-2 text-sm"><input type="checkbox" checked={notify} onChange={(e) => setNotify(e.target.checked)} />Notify on routine outcomes</label>
      {notify && !member && <NotificationTargets botId={botId} selected={notificationBindingIds} onChange={setNotificationBindingIds} />}
      {error && <p role="alert" className="text-sm text-danger">{error}</p>}
      <div className="sticky -bottom-6 flex gap-2 border-t border-border bg-background/95 py-3 backdrop-blur"><Button type="submit" size="sm" disabled={!hasTriggers}>{busy ? "Saving…" : "Save routine"}</Button><Button variant="ghost" size="sm" onClick={onCancel}>Cancel</Button></div>
    </fieldset>
  </form>;
}

function MenuItem({ icon, disabled, onClick, children }: { icon: ReactNode; disabled?: boolean; onClick: () => void; children: ReactNode }) {
  return <button type="button" role="menuitem" disabled={disabled} onClick={onClick} className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm hover:bg-accent disabled:opacity-50">{icon}{children}</button>;
}

function ScheduleFields({ prefix, index, preset, onChange }: { prefix: string; index: number; preset: CronPreset; onChange: (fields: Partial<CronPreset>) => void }) {
  const n = index + 1;
  const timed = preset.freq === "Every day" || preset.freq === "Weekdays" || preset.freq === "Every week" || preset.freq === "Every month";
  return <div className="grid gap-2">
    <div className="flex flex-wrap items-end gap-2">
      <div className="grid gap-1"><label htmlFor={`${prefix}-freq`} className="text-xs text-muted-foreground">{`Repeat ${n}`}</label>
        <Select id={`${prefix}-freq`} value={preset.freq} onChange={(e) => { const freq = e.target.value as PresetFreq; onChange(freq === "Advanced" ? { freq, cron: cronFromPreset(preset) } : { ...defaultPreset(freq), time: preset.time, weekday: preset.weekday }); }}>{PRESET_FREQS.map((freq) => <option key={freq} value={freq}>{freq === "Advanced" ? "Custom cron" : freq}</option>)}</Select></div>
      {preset.freq === "Every week" && <div className="grid gap-1"><label htmlFor={`${prefix}-day`} className="text-xs text-muted-foreground">{`Day ${n}`}</label><Select id={`${prefix}-day`} value={preset.weekday} onChange={(e) => onChange({ weekday: Number(e.target.value) })}>{WEEKDAY_NAMES.map((day, value) => <option key={day} value={value}>{day}</option>)}</Select></div>}
      {timed && <div className="grid gap-1"><label htmlFor={`${prefix}-time`} className="text-xs text-muted-foreground">{`Time ${n}`}</label><Input id={`${prefix}-time`} type="time" required value={preset.time} onChange={(e) => onChange({ time: e.target.value })} /></div>}
      {preset.freq === "Interval" && <>
        <div className="grid gap-1"><label htmlFor={`${prefix}-n`} className="text-xs text-muted-foreground">{`Every ${n}`}</label><Input id={`${prefix}-n`} type="number" min={1} max={preset.unit === "minutes" ? 59 : preset.unit === "hours" ? 23 : 31} required className="w-24" value={preset.n} onChange={(e) => onChange({ n: Number(e.target.value) })} /></div>
        <div className="grid gap-1"><label htmlFor={`${prefix}-unit`} className="text-xs text-muted-foreground">{`Unit ${n}`}</label><Select id={`${prefix}-unit`} value={preset.unit} onChange={(e) => onChange({ unit: e.target.value as IntervalUnit })}><option value="minutes">minutes</option><option value="hours">hours</option><option value="days">days</option></Select></div>
      </>}
    </div>
    {preset.freq === "Advanced" && <div className="grid gap-1"><label htmlFor={`${prefix}-cron`} className="text-xs text-muted-foreground">{`Cron ${n}`}</label><Input id={`${prefix}-cron`} required value={preset.cron} placeholder="minute hour day month weekday" onChange={(e) => onChange({ cron: e.target.value })} /></div>}
    <p className="text-xs text-muted-foreground">{describePreset(preset)}</p>
  </div>;
}

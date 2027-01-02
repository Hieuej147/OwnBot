import { defaultPreset, localTimezone } from "@ownbot/client-core";
import { TASK_CHECK_IN_PROMPT, ThinkingLevelSchema, type Schedule } from "@ownbot/contracts";
import { useState } from "react";
import { ScrollView, View } from "react-native";
import { Text } from "../shared/text";
import { createRoutine, routineFailure, updateRoutine } from "../../lib/routines/api";
import { createRoutineBody, fixedTiming, routineForm, routineFormProblem, routinePatch, type RoutineForm } from "../../lib/routines/form";
import { useAccountTimezone, useRoutinesChanged } from "../../lib/routines/queries";
import { useBotRecord, useMember, useModels, useOwnerModel } from "../../lib/bots/queries";
import { useSession } from "../../lib/session/session";
import { Disclosure } from "../content/primitives";
import { ScreenHeader } from "../inbox/screen-header";
import { Button } from "../shared/button";
import { SelectField, TextField, ToggleField } from "../shared/form";
import { useLeave } from "../shared/use-leave";
import { ScheduleCard } from "./schedule-card";

const levels = [{ value: "" as const, label: "Use the bot's setting" }, ...ThinkingLevelSchema.options.map((value) => ({ value, label: value[0]!.toUpperCase() + value.slice(1) }))];
const chats = [{ value: "" as const, label: "Off" }, { value: "slack" as const, label: "Slack" }, { value: "teams" as const, label: "Microsoft Teams" }];

export function RoutineEditor({ routine, botId, channelId, onDone }: {
  routine?: Schedule; botId: string;
  /** A group routine posts its prompt in this group as a request for the bot. */
  channelId?: string | undefined; onDone: () => void;
}) {
  const { request } = useSession();
  const member = useMember();
  const bot = useBotRecord(botId).bot;
  const provider = bot?.runtime.kind === "cli" ? bot.runtime.provider : null;
  const ownerModel = useOwnerModel(provider, bot?.memberPrivate === true);
  const catalog = useModels(ownerModel.model ? provider : null);
  const changed = useRoutinesChanged();
  const account = useAccountTimezone().data;
  const [saved] = useState(() => routineForm(routine));
  const [form, setForm] = useState(saved);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const unsaved = JSON.stringify(form) !== JSON.stringify(saved);
  const leave = useLeave(unsaved && !saving);
  const update = (change: Partial<RoutineForm>) => { setError(undefined); setForm((current) => ({ ...current, ...change })); };
  const fixed = fixedTiming(routine);
  const here = localTimezone();
  const zones = [...new Set([saved.timezone, form.timezone, here].filter((zone) => zone !== null))];

  async function save() {
    const problem = routineFormProblem(form, routine);
    setError(problem);
    if (problem || saving) return;
    setSaving(true);
    try {
      const submitted = ownerModel.model === undefined ? form : { ...form, modelId: saved.modelId };
      if (routine) {
        const patch = routinePatch(routine, submitted, account ?? here);
        if (Object.keys(patch).length) await updateRoutine(request, routine.id, patch);
      } else await createRoutine(request, createRoutineBody(submitted, { botId, channelId }));
      await changed();
      onDone();
    } catch (cause) { setError(routineFailure(cause)); setSaving(false); }
  }

  return <View className="flex-1">
    <ScreenHeader title={routine ? "Edit routine" : "New routine"} back={leave} />
    <ScrollView keyboardShouldPersistTaps="handled" contentContainerClassName="gap-4 px-5 pb-6">
      <TextField label="Name" testID="routine-name" maxLength={200} editable={!saving} value={form.name} onChangeText={(name) => update({ name })} />
      <TextField label="Instruction" testID="routine-prompt" placeholder="What should the bot do each time?" maxLength={16_384} lines={5} editable={!saving}
        value={form.prompt} onChangeText={(prompt) => update({ prompt })} />
      {!channelId && !form.prompt.trim() && <Button label="Use task check-in prompt" secondary disabled={saving}
        onPress={() => update({ prompt: TASK_CHECK_IN_PROMPT })} />}
      <View className="gap-3">
        <Text accessibilityRole="header" className="font-medium text-foreground">When to run</Text>
        {fixed ? <Text className="text-muted-foreground">{fixed === "once"
          ? `This reminder runs once${routine?.nextRunAt ? `, at ${new Date(routine.nextRunAt).toLocaleString()}` : ""}. Ask the bot for a new reminder to change the time.`
          : "This routine uses several time zones. Create a new one to change its timing."}</Text> : <>
          {form.schedules.map((preset, index) => <ScheduleCard key={index} index={index} preset={preset} disabled={saving}
            onChange={(next) => update({ schedules: form.schedules.map((item, at) => at === index ? next : item) })}
            onRemove={() => update({ schedules: form.schedules.filter((_, at) => at !== index) })} />)}
          <Button label="Add schedule" secondary disabled={saving || form.schedules.length >= 20}
            onPress={() => update({ schedules: [...form.schedules, defaultPreset()] })} />
          <SelectField label="Time zone" value={form.timezone ?? ""} disabled={saving}
            options={[{ value: "", label: account ? `Your account (${account})` : "Your account" }, ...zones.map((zone) => ({ value: zone, label: zone }))]}
            onChange={(zone) => update({ timezone: zone || null })} />
        </>}
      </View>
      <ToggleField label="Notify me when it finishes" value={form.notify} disabled={saving} onChange={(notify) => update({ notify })} />
      <Disclosure label="Advanced" initiallyOpen={false}>
        <View className="gap-4">
          {ownerModel.model !== undefined ? <Text className="text-muted-foreground">Model chosen by the host owner: {catalog.data?.find(({ id }) => id === ownerModel.model)?.name ?? ownerModel.model ?? "Provider default"}</Text>
            : !ownerModel.loading && <TextField label="Model" placeholder="Use the bot's model" autoCapitalize="none" autoCorrect={false} maxLength={200} editable={!saving}
              value={form.modelId} onChangeText={(modelId) => update({ modelId })} />}
          <SelectField label="Thinking" value={form.thinking} options={levels} disabled={saving} onChange={(thinking) => update({ thinking })} />
          {!member && <>
            <ToggleField label="Run on a webhook" note="Get its address and secret on the web, under the routine's Webhook tab." value={form.webhook} disabled={saving}
              onChange={(webhook) => update({ webhook })} />
            <ToggleField label="Run on a GitHub event" value={form.github} disabled={saving} onChange={(github) => update({ github })} />
            <SelectField label="Run on a message from" value={form.messageProvider} options={chats} disabled={saving}
              onChange={(messageProvider) => update({ messageProvider })} />
          </>}
        </View>
      </Disclosure>
      {error && <Text accessibilityRole="alert" className="text-destructive">{error}</Text>}
      <Button label={saving ? "Saving…" : "Save"} testID="routine-save" disabled={saving || (!!routine && !unsaved)} onPress={() => { void save(); }} />
    </ScrollView>
  </View>;
}

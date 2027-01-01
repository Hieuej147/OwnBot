import { PRESET_FREQS, WEEKDAY_NAMES, defaultPreset, type CronPreset, type IntervalUnit, type PresetFreq } from "@ownbot/client-core";
import { View } from "react-native";
import { Text } from "../shared/text";
import { IconButton } from "../inbox/screen-header";
import { SelectField, TextField } from "../shared/form";
import { TimeField } from "../shared/time-field";

const frequencies = PRESET_FREQS.map((value) => ({ value, label: value === "Advanced" ? "Custom (cron)" : value }));
const weekdays = WEEKDAY_NAMES.map((label, index) => ({ value: String(index), label }));
const units = (["minutes", "hours", "days"] as const).map((value) => ({ value, label: value }));
const timed: readonly PresetFreq[] = ["Every day", "Weekdays", "Every week", "Every month"];

export function ScheduleCard({ index, preset, disabled, onChange, onRemove }: {
  index: number; preset: CronPreset; disabled: boolean; onChange: (preset: CronPreset) => void; onRemove: () => void;
}) {
  const update = (change: Partial<CronPreset>) => onChange({ ...preset, ...change });
  return <View className="gap-3 rounded-xl bg-card p-3">
    <View className="flex-row items-center">
      <Text className="flex-1 font-semibold text-foreground">Schedule {index + 1}</Text>
      <IconButton icon="close" label={`Remove schedule ${index + 1}`} onPress={onRemove} />
    </View>
    <SelectField label="Repeat" value={preset.freq} options={frequencies} disabled={disabled} testID={`schedule-${index}-repeat`}
      onChange={(freq) => onChange({ ...defaultPreset(freq), time: preset.time })} />
    {preset.freq === "Every week" && <SelectField label="Day" value={String(preset.weekday)} options={weekdays} disabled={disabled}
      onChange={(weekday) => update({ weekday: Number(weekday) })} />}
    {timed.includes(preset.freq) && <TimeField label={preset.freq === "Every month" ? "Time on the 1st" : "Time"} value={preset.time} disabled={disabled}
      testID={`schedule-${index}-time`} onChange={(time) => update({ time })} />}
    {preset.freq === "Interval" && <>
      <TextField label="Every" keyboardType="number-pad" maxLength={3} editable={!disabled} value={Number.isNaN(preset.n) ? "" : String(preset.n)}
        onChangeText={(text) => update({ n: /^\d+$/.test(text) ? Number(text) : NaN })} />
      <SelectField<IntervalUnit> label="Unit" value={preset.unit} options={units} disabled={disabled} onChange={(unit) => update({ unit })} />
    </>}
    {preset.freq === "Advanced" && <TextField label="Cron expression" note="Minute, hour, day, month, weekday" autoCapitalize="none" autoCorrect={false}
      maxLength={100} editable={!disabled} value={preset.cron} onChangeText={(cron) => update({ cron })} />}
  </View>;
}

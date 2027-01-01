import DateTimePicker from "@react-native-community/datetimepicker";
import { useState } from "react";
import { Platform, Pressable } from "react-native";
import { Text } from "./text";
import { Button } from "./button";
import { Field } from "./form";
import { Icon } from "./icon";

/** A time of day as "HH:MM", chosen with the phone's clock. */
export function TimeField({ label, value, disabled, testID, onChange }: {
  label: string; value: string; disabled?: boolean; testID?: string; onChange: (value: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [hour = 9, minute = 0] = value.split(":").map(Number);
  return <Field label={label}>
    <Pressable accessibilityRole="button" accessibilityLabel={`${label}: ${value}`} testID={testID} disabled={disabled} onPress={() => setOpen(true)}
      className="min-h-12 flex-row items-center gap-2 rounded-xl border border-border bg-card px-3 active:opacity-70 disabled:opacity-50">
      <Text className="flex-1 text-base text-foreground">{value}</Text>
      <Icon name="clock" size={18} className="text-muted-foreground" />
    </Pressable>
    {open && !disabled && <>
      <DateTimePicker value={new Date(2000, 0, 1, hour, minute)} mode="time" is24Hour display={Platform.OS === "ios" ? "spinner" : "default"}
        onDismiss={() => setOpen(false)} onValueChange={(_, chosen) => {
          if (Platform.OS === "android") setOpen(false);
          onChange([chosen.getHours(), chosen.getMinutes()].map((part) => String(part).padStart(2, "0")).join(":"));
        }} />
      {Platform.OS === "ios" && <Button label="Done" onPress={() => setOpen(false)} />}
    </>}
  </Field>;
}

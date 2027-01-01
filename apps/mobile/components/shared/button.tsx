import { Pressable } from "react-native";
import { Text } from "./text";

export function Button({ label, accessibilityLabel = label, testID, onPress, disabled, secondary }: {
  label: string;
  accessibilityLabel?: string;
  testID?: string;
  onPress: () => void;
  disabled?: boolean;
  secondary?: boolean;
}) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={accessibilityLabel} accessibilityState={{ disabled }}
      testID={testID} onPress={onPress} disabled={disabled}
      className={`min-h-12 min-w-12 items-center justify-center rounded-full px-5 active:opacity-80 disabled:opacity-50 ${secondary ? "border border-border bg-card" : "bg-primary"}`}>
      <Text className={`font-semibold ${secondary ? "text-foreground" : "text-primary-foreground"}`}>{label}</Text>
    </Pressable>
  );
}

import { Pressable, Text } from "react-native";

export function Button({ label, testID, onPress, disabled, secondary }: {
  label: string;
  testID?: string;
  onPress: () => void;
  disabled?: boolean;
  secondary?: boolean;
}) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled }}
      testID={testID} onPress={onPress} disabled={disabled}
      className={`min-h-12 min-w-12 items-center justify-center rounded-lg px-3 active:opacity-80 disabled:opacity-50 ${secondary ? "bg-muted" : "bg-primary"}`}>
      <Text className={`font-semibold ${secondary ? "text-foreground" : "text-primary-foreground"}`}>{label}</Text>
    </Pressable>
  );
}

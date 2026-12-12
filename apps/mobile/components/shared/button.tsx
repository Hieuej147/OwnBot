import { Pressable, StyleSheet, Text } from "react-native";
import { useTheme } from "../../lib/appearance/theme";

export function Button({ label, testID, onPress, disabled, secondary }: {
  label: string;
  testID?: string;
  onPress: () => void;
  disabled?: boolean;
  secondary?: boolean;
}) {
  const theme = useTheme();
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled }}
      testID={testID} onPress={onPress} disabled={disabled}
      style={[buttonStyle, { backgroundColor: secondary ? theme.muted : theme.primary, opacity: disabled ? 0.5 : 1 }]}>
      <Text style={{ color: secondary ? theme.text : theme.onPrimary, fontWeight: "600" }}>{label}</Text>
    </Pressable>
  );
}

export const buttonStyle = StyleSheet.create({
  button: { minHeight: 48, minWidth: 48, borderRadius: 9, alignItems: "center", justifyContent: "center", paddingHorizontal: 12 },
}).button;

import { Pressable, StyleSheet, Text, View } from "react-native";
import { useTheme } from "../../lib/appearance/theme";
import { Icon } from "../shared/icon";

export function Checkable({ label, description, role = "checkbox", checked, disabled, onPress }: {
  label: string; description?: string | undefined; role?: "checkbox" | "radio"; checked: boolean; disabled: boolean; onPress: () => void;
}) {
  const theme = useTheme();
  return <Pressable accessibilityRole={role} accessibilityState={{ checked, disabled }} disabled={disabled} onPress={onPress}
    style={[styles.option, { borderColor: checked ? theme.primary : theme.border, backgroundColor: checked ? theme.muted : theme.card }]}>
    <View style={[styles.mark, { borderColor: theme.secondary, borderRadius: role === "radio" ? 12 : 4 }]}>
      {checked && <Icon name="check" color={theme.text} size={16} />}
    </View>
    <View style={{ flexShrink: 1 }}>
      <Text style={{ color: theme.text }}>{label}</Text>
      {description && <Text style={{ color: theme.secondary }}>{description}</Text>}
    </View>
  </Pressable>;
}

const styles = StyleSheet.create({
  option: { minHeight: 48, flexDirection: "row", gap: 8, alignItems: "center", borderWidth: 1, borderRadius: 8, padding: 8 },
  mark: { width: 21, height: 21, alignItems: "center", justifyContent: "center", borderWidth: 1 },
});

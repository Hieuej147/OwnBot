import { Pressable, StyleSheet, Text, View } from "react-native";
import type { ReactNode } from "react";
import { useTheme } from "../../lib/appearance/theme";
import { Icon, type IconName } from "../shared/icon";

export function IconButton({ icon, label, onPress, testID, primary }: {
  icon: IconName; label: string; onPress: () => void; testID?: string; primary?: boolean;
}) {
  const theme = useTheme();
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={onPress} testID={testID}
      style={({ pressed }) => [styles.button, { backgroundColor: primary ? theme.primary : pressed ? theme.muted : undefined }]}>
      <Icon name={icon} color={primary ? theme.onPrimary : theme.text} />
    </Pressable>
  );
}

export function ScreenHeader({ title, back, children }: { title: string; back?: () => void; children?: ReactNode }) {
  const theme = useTheme();
  return (
    <View style={styles.header}>
      {back && <IconButton icon="back" label="Back" onPress={back} testID="screen-back" />}
      <Text accessibilityRole="header" style={[styles.title, { color: theme.text }]}>{title}</Text>
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  header: { flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 12, paddingVertical: 8 },
  title: { flex: 1, fontSize: 24, fontWeight: "700", marginHorizontal: 6 },
  button: { minHeight: 48, minWidth: 48, borderRadius: 24, alignItems: "center", justifyContent: "center" },
});

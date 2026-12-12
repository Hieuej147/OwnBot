import { StyleSheet, Switch, Text, View } from "react-native";
import { useTheme } from "../../lib/appearance/theme";
import { useMobilePush } from "../../lib/notifications/push";

export function NotificationSetting() {
  const theme = useTheme();
  const push = useMobilePush();
  return <View style={styles.group}>
    <View style={styles.row}>
      <Text style={[styles.label, { color: theme.text }]}>Push notifications</Text>
      <Switch accessibilityLabel="Push notifications" testID="push-notifications" value={push.registered}
        disabled={push.unavailable || push.busy} onValueChange={(enabled) => void push.change(enabled)} style={styles.control} />
    </View>
    <Text style={{ color: theme.secondary }}>{push.detail}</Text>
    {!!push.error && <Text accessibilityRole="alert" style={{ color: theme.error }}>{push.error}</Text>}
  </View>;
}

const styles = StyleSheet.create({
  group: { gap: 4, paddingVertical: 8 },
  row: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  label: { flexShrink: 1, fontSize: 16 },
  control: { minWidth: 48, minHeight: 48 },
});

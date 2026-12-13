import { Switch, Text, View } from "react-native";
import { useMobilePush } from "../../lib/notifications/push";

export function NotificationSetting() {
  const push = useMobilePush();
  return <View className="gap-1 py-2">
    <View className="flex-row items-center justify-between gap-2">
      <Text className="shrink text-base text-foreground">Push notifications</Text>
      <Switch accessibilityLabel="Push notifications" testID="push-notifications" value={push.registered}
        disabled={push.unavailable || push.busy} onValueChange={(enabled) => void push.change(enabled)}
        style={{ minWidth: 48, minHeight: 48 }} />
    </View>
    <Text className="text-muted-foreground">{push.detail}</Text>
    {!!push.error && <Text accessibilityRole="alert" className="text-destructive">{push.error}</Text>}
  </View>;
}

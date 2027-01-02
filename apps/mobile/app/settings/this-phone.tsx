import { useRouter } from "expo-router";
import { ScrollView, View } from "react-native";
import { Text } from "../../components/shared/text";
import { ScreenHeader } from "../../components/inbox/screen-header";
import { RowGroup, ToggleField } from "../../components/shared/form";
import { SafeArea } from "../../components/shared/safe-area";
import { useMobilePush } from "../../lib/notifications/push";

const types = [
  { key: "messages", label: "Messages" },
  { key: "attention", label: "Needs attention" },
  { key: "routines", label: "Routines" },
] as const;

export default function ThisPhoneScreen() {
  const router = useRouter();
  const push = useMobilePush();
  const disabled = push.unavailable || push.busy;
  return <SafeArea className="flex-1 bg-background">
    <ScreenHeader title="This phone" back={() => router.back()} />
    <ScrollView contentContainerClassName="gap-4 px-5 pb-5">
      <RowGroup>
        <View className="px-4 pb-3">
          <ToggleField label="Push notifications" note={push.detail} value={push.registered} disabled={disabled}
            testID="push-notifications" onChange={push.change} />
        </View>
      </RowGroup>
      <RowGroup title="Notification types">
        <View className="px-4">
          {types.map(({ key, label }) => <ToggleField key={key} label={label} value={push.settings?.[key] ?? push.registered}
            disabled={disabled || !push.registered || !push.settings} testID={`push-${key}`} onChange={(enabled) => push.changeKind(key, enabled)} />)}
        </View>
      </RowGroup>
      {!!push.error && <Text accessibilityRole="alert" className="text-destructive">{push.error}</Text>}
    </ScrollView>
  </SafeArea>;
}

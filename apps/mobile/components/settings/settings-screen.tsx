import Constants from "expo-constants";
import { useRouter } from "expo-router";
import { Alert, ScrollView, Text, View } from "react-native";
import { useAuth } from "../../lib/session/session-root";
import { ScreenHeader } from "../inbox/screen-header";
import { Button } from "../shared/button";
import { SafeArea } from "../shared/safe-area";
import { NotificationSetting } from "./notification-setting";

export function SettingsScreen() {
  const router = useRouter();
  const { state } = useAuth();
  if (state.status !== "signed-in") return null;
  const { user } = state.me;
  const { origin, signOut } = state.session;

  function confirm(changeHost: boolean) {
    const label = changeHost ? "Change host" : "Sign out";
    Alert.alert(label, "This removes the saved chats and device key from this phone.", [
      { text: "Cancel", style: "cancel" }, { text: label, style: "destructive", onPress: signOut },
    ]);
  }

  return (
    <SafeArea className="flex-1 bg-background">
      <ScreenHeader title="Settings" back={() => router.back()} />
      <ScrollView contentContainerClassName="gap-4 px-5 pb-5">
        <View className="gap-2 border-b border-border py-3">
          <Text className="text-muted-foreground">Signed in as</Text>
          {user.name && <Text className="text-base text-foreground">{user.name}</Text>}
          <Text selectable className="text-base text-foreground">{user.email}</Text>
        </View>
        <View className="gap-2 border-b border-border py-3">
          <Text className="text-muted-foreground">Host</Text>
          <Text selectable className="text-base text-foreground">{origin}</Text>
          <Button label="Change host" secondary onPress={() => confirm(true)} />
        </View>
        <NotificationSetting />
        <View className="gap-2 border-b border-border py-3">
          <Text className="text-muted-foreground">App version</Text>
          <Text className="text-base text-foreground">{Constants.expoConfig?.version ?? "Unknown"}</Text>
        </View>
        <Button label="Sign out" testID="sign-out" onPress={() => confirm(false)} secondary />
      </ScrollView>
    </SafeArea>
  );
}

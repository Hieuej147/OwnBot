import Constants from "expo-constants";
import { useRouter } from "expo-router";
import { Alert, ScrollView, StyleSheet, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useTheme } from "../../lib/appearance/theme";
import { useAuth } from "../../lib/session/session-root";
import { ScreenHeader } from "../inbox/screen-header";
import { Button } from "../shared/button";
import { NotificationSetting } from "./notification-setting";

export function SettingsScreen() {
  const theme = useTheme();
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
    <SafeAreaView style={[styles.page, { backgroundColor: theme.background }]}>
      <ScreenHeader title="Settings" back={() => router.back()} />
      <ScrollView contentContainerStyle={styles.content}>
        <View style={[styles.section, { borderColor: theme.border }]}>
          <Text style={{ color: theme.secondary }}>Signed in as</Text>
          {user.name && <Text style={[styles.value, { color: theme.text }]}>{user.name}</Text>}
          <Text selectable style={[styles.value, { color: theme.text }]}>{user.email}</Text>
        </View>
        <View style={[styles.section, { borderColor: theme.border }]}>
          <Text style={{ color: theme.secondary }}>Host</Text>
          <Text selectable style={[styles.value, { color: theme.text }]}>{origin}</Text>
          <Button label="Change host" secondary onPress={() => confirm(true)} />
        </View>
        <NotificationSetting />
        <View style={[styles.section, { borderColor: theme.border }]}>
          <Text style={{ color: theme.secondary }}>App version</Text>
          <Text style={[styles.value, { color: theme.text }]}>{Constants.expoConfig?.version ?? "Unknown"}</Text>
        </View>
        <Button label="Sign out" testID="sign-out" onPress={() => confirm(false)} secondary />
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1 }, content: { paddingHorizontal: 20, paddingBottom: 20, gap: 16 },
  section: { borderBottomWidth: StyleSheet.hairlineWidth, paddingVertical: 12, gap: 8 },
  value: { fontSize: 16 },
});

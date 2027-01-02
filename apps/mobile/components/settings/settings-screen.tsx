import Constants from "expo-constants";
import { useRouter } from "expo-router";
import { Alert, ScrollView, View } from "react-native";
import { Text } from "../shared/text";
import { useAuth } from "../../lib/session/session-root";
import { leaveHost } from "../../lib/settings/api";
import { leftHost } from "../../lib/settings/people";
import { useHostManager } from "../../lib/settings/queries";
import { ScreenHeader } from "../inbox/screen-header";
import { Button } from "../shared/button";
import { Row, RowGroup } from "../shared/form";
import { SafeArea } from "../shared/safe-area";

export function SettingsScreen() {
  const router = useRouter();
  const { state } = useAuth();
  const manager = useHostManager();
  if (state.status !== "signed-in") return null;
  const { user } = state.me;
  const { origin, request, signOut } = state.session;

  function confirm(changeHost: boolean) {
    const label = changeHost ? "Change host" : "Sign out";
    Alert.alert(label, "This removes the saved chats from this phone and revokes its device key. You need a new key to connect again.", [
      { text: "Cancel", style: "cancel" }, { text: label, style: "destructive", onPress: signOut },
    ]);
  }

  function confirmLeave() {
    const leave = async () => {
      // The host revokes this phone's key too, so the saved chats go with it.
      if (await leaveHost(request).then(() => true, leftHost)) signOut();
      else Alert.alert("Could not leave the host", "Try again.");
    };
    Alert.alert("Leave this host?", "Your sessions and device keys will be revoked, your routines will stop, and the host will retain your data.", [
      { text: "Cancel", style: "cancel" }, { text: "Leave host", style: "destructive", onPress: () => { void leave(); } },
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
        <RowGroup title="Personal settings">
          <Row icon="server" label="Providers" detail="Provider access for your workspace" testID="settings-workspace-providers" onPress={() => router.push("/settings/workspace-providers")} />
          <Row icon="link" label="Connections" detail="Accounts your bots may use" testID="settings-connections" onPress={() => router.push("/settings/connections")} />
          <Row icon="key" label="Vault" detail="Saved keys and logins" testID="settings-vault" onPress={() => router.push("/settings/vault")} />
          <Row icon="users" label="Archived groups" testID="settings-archived-groups" onPress={() => router.push("/settings/archived-groups")} />
        </RowGroup>
        {manager && <RowGroup title="Host administration">
          <Row icon="server" label="Host providers" detail="Manage host provider accounts" testID="settings-providers" onPress={() => router.push("/settings/providers")} />
          <Row icon="user" label="People" detail="Members and invitations" testID="settings-people" onPress={() => router.push("/settings/people")} />
          <Row icon="clock" label="Sign-in activity" detail="Recent sign-ins and access changes" testID="settings-sign-in-activity" onPress={() => router.push("/settings/sign-in-activity")} />
        </RowGroup>}
        <RowGroup>
          <Row label="This phone" detail="Push notifications" testID="settings-this-phone" onPress={() => router.push("/settings/this-phone")} />
        </RowGroup>
        <View className="gap-2 border-b border-border py-3">
          <Text className="text-muted-foreground">App version</Text>
          <Text className="text-base text-foreground">{Constants.expoConfig?.version ?? "Unknown"}</Text>
        </View>
        <Button label="Sign out" testID="sign-out" onPress={() => confirm(false)} secondary />
        {user.role !== "owner" && <Button label="Leave host" testID="leave-host" onPress={confirmLeave} secondary />}
      </ScrollView>
    </SafeArea>
  );
}

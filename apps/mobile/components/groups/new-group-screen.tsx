import { CHANNEL_MEMBER_MAX, CHANNEL_NAME_MAX_LENGTH } from "@ownbot/contracts";
import { queryKeys } from "@ownbot/client-core";
import { useQueryClient } from "@tanstack/react-query";
import { useIsFocused, useRouter } from "expo-router";
import { useState } from "react";
import { Alert, Pressable, ScrollView, View } from "react-native";
import { Text } from "../shared/text";
import { showInitialLoading } from "../../lib/appearance/initial-loading";
import { createGroup, groupFailure } from "../../lib/groups/api";
import { useBots } from "../../lib/inbox/use-inbox";
import { useSession } from "../../lib/session/session";
import { useAuth } from "../../lib/session/session-root";
import { ScreenHeader } from "../inbox/screen-header";
import { BotAvatar } from "../shared/bot-avatar";
import { Button } from "../shared/button";
import { TextField } from "../shared/form";
import { Icon } from "../shared/icon";
import { SafeArea } from "../shared/safe-area";
import { Skeleton } from "../shared/skeleton";

export function NewGroupScreen() {
  return useAuth().state.status === "signed-in" ? <NewGroup /> : null;
}

function NewGroup() {
  const router = useRouter();
  const client = useQueryClient();
  const { request } = useSession();
  const bots = useBots(useIsFocused());
  const [name, setName] = useState("");
  const [chosen, setChosen] = useState<readonly string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const full = chosen.length >= CHANNEL_MEMBER_MAX;

  async function create() {
    if (busy) return;
    if (!name.trim()) { setError("Give the group a name."); return; }
    setBusy(true);
    setError(undefined);
    try {
      const { group, memberError } = await createGroup(request, name.trim(), chosen);
      client.setQueryData(queryKeys.channel(group.id), group);
      void client.invalidateQueries({ queryKey: queryKeys.channels, exact: true });
      if (memberError) Alert.alert("The group was created", `One bot could not join. ${groupFailure(memberError)}`);
      router.replace({ pathname: "/group/[groupId]", params: { groupId: group.id } });
    } catch (cause) { setError(groupFailure(cause)); setBusy(false); }
  }

  return <SafeArea className="flex-1 bg-background">
    <ScreenHeader title="New group" back={() => router.back()} />
    <ScrollView keyboardShouldPersistTaps="handled" contentContainerClassName="gap-4 px-5 pb-6">
      <TextField label="Name" testID="group-name" maxLength={CHANNEL_NAME_MAX_LENGTH} editable={!busy} value={name} onChangeText={setName} />
      <View className="gap-1">
        <Text accessibilityRole="header" className="font-medium text-foreground">Bots ({chosen.length}/{CHANNEL_MEMBER_MAX})</Text>
        {showInitialLoading(bots) && <Skeleton label="Loading bots" layout="members" />}
        {bots.isError && <Button label="Could not load bots. Try again" secondary onPress={() => { void bots.refetch(); }} />}
        {bots.data?.map((bot) => {
          const checked = chosen.includes(bot.id);
          const disabled = busy || (full && !checked);
          return <Pressable key={bot.id} accessibilityRole="checkbox" accessibilityLabel={bot.name} accessibilityState={{ checked, disabled }} disabled={disabled}
            testID={`group-bot-${bot.id}`} onPress={() => setChosen(checked ? chosen.filter((id) => id !== bot.id) : [...chosen, bot.id])}
            className="min-h-14 flex-row items-center gap-3 rounded-lg px-1 active:bg-muted disabled:opacity-50">
            <BotAvatar bot={bot} size={40} />
            <Text numberOfLines={1} className="flex-1 text-base text-foreground">{bot.name}</Text>
            <View className={`size-6 items-center justify-center rounded-full border ${checked ? "border-primary bg-primary" : "border-border"}`}>
              {checked && <Icon name="check" size={16} className="text-primary-foreground" />}
            </View>
          </Pressable>;
        })}
      </View>
      {error && <Text accessibilityRole="alert" className="text-destructive">{error}</Text>}
      <Button label={busy ? "Creating…" : "Create group"} testID="group-create" disabled={busy || !name.trim()} onPress={() => { void create(); }} />
    </ScrollView>
  </SafeArea>;
}

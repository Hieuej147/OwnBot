import type { BotOverview } from "@ownbot/contracts";
import { useRouter } from "expo-router";
import { useState } from "react";
import { RefreshControl, ScrollView, View } from "react-native";
import { Text } from "../shared/text";
import { showInitialLoading } from "../../lib/appearance/initial-loading";
import { cancelWait, routineFailure } from "../../lib/routines/api";
import { useRoutines, useRoutinesChanged, useWaits } from "../../lib/routines/queries";
import { useSession } from "../../lib/session/session";
import { BotScreen } from "../bots/bot-screen";
import { IconButton, ScreenHeader } from "../inbox/screen-header";
import { Button } from "../shared/button";
import { Skeleton } from "../shared/skeleton";
import { RoutineRow } from "./routine-row";

export function BotRoutinesScreen() {
  return <BotScreen title="Routines">{(bot) => <BotRoutines bot={bot} />}</BotScreen>;
}

function BotRoutines({ bot }: { bot: BotOverview }) {
  const router = useRouter();
  const query = useRoutines();
  const { data, isError, isRefetching, refetch } = query;
  // A group's routines are in that group's settings.
  const routines = data?.filter((routine) => routine.botId === bot.id && !routine.channelId) ?? [];
  const open = (routineId: string) => router.push({ pathname: "/bot/[botId]/routines/[routineId]", params: { botId: bot.id, routineId } });
  return <>
    <ScreenHeader title="Routines" back={() => router.back()}><IconButton icon="plus" label="New routine" testID="routine-new" onPress={() => open("new")} /></ScreenHeader>
    <ScrollView contentContainerClassName="gap-3 px-4 pb-6" refreshControl={<RefreshControl refreshing={isRefetching} onRefresh={() => { void refetch(); }} />}>
      {showInitialLoading(query) && <Skeleton label="Loading routines" layout="routines" />}
      {isError && <><Text accessibilityRole="alert" className="text-destructive">Could not load routines.</Text>
        <Button label="Retry" secondary onPress={() => { void refetch(); }} /></>}
      {data && !routines.length && <Text className="px-1 text-muted-foreground">{`No routines yet. A routine asks ${bot.name} to do something on a schedule.`}</Text>}
      {routines.map((routine) => <RoutineRow key={routine.id} routine={routine} onOpen={() => open(routine.id)} />)}
      <Waits botId={bot.id} />
    </ScrollView>
  </>;
}

function Waits({ botId }: { botId: string }) {
  const { request } = useSession();
  const waits = useWaits(botId);
  const changed = useRoutinesChanged();
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  async function cancel(id: string) {
    setBusy(id);
    setError(undefined);
    try { await cancelWait(request, id); await changed(); }
    catch (cause) { setError(routineFailure(cause)); }
    finally { setBusy(undefined); }
  }
  if (!waits.length) return null;
  return <View className="gap-2 pt-2">
    <Text accessibilityRole="header" className="px-1 text-sm font-semibold text-muted-foreground">Waiting for a routine run</Text>
    {waits.map((wait) => <View key={wait.id} className="gap-2 rounded-xl bg-card p-4">
      <Text className="text-foreground">{wait.note}</Text>
      <Button label="Cancel wait" secondary disabled={busy !== undefined} onPress={() => { void cancel(wait.id); }} />
    </View>)}
    {error && <Text accessibilityRole="alert" className="text-destructive">{error}</Text>}
  </View>;
}

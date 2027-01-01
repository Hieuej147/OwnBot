import { routineSummary, runOutcome } from "@ownbot/client-core";
import type { Schedule } from "@ownbot/contracts";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useState } from "react";
import { Alert, Pressable, RefreshControl, ScrollView, View } from "react-native";
import { Text } from "../shared/text";
import { showInitialLoading } from "../../lib/appearance/initial-loading";
import { deleteRoutine, routineFailure, runRoutine } from "../../lib/routines/api";
import { useRoutineRuns, useRoutines, useRoutinesChanged } from "../../lib/routines/queries";
import { useSession } from "../../lib/session/session";
import { useAuth } from "../../lib/session/session-root";
import { ScreenHeader } from "../inbox/screen-header";
import { Button } from "../shared/button";
import { Row, RowGroup } from "../shared/form";
import { SafeArea } from "../shared/safe-area";
import { Skeleton } from "../shared/skeleton";
import { RoutineEditor } from "./routine-editor";
import { RoutineRow } from "./routine-row";

/** A routine's runs and actions, its editor, or the form for a new one ("new" as the ID). */
export function RoutineScreen() {
  const { botId, routineId, channelId } = useLocalSearchParams<{ botId: string; routineId: string; channelId?: string }>();
  const router = useRouter();
  const signedIn = useAuth().state.status === "signed-in";
  if (!signedIn) return null;
  return <SafeArea className="flex-1 bg-background">
    {routineId === "new" ? <RoutineEditor botId={botId} channelId={channelId} onDone={() => router.back()} /> : <Loaded key={routineId} id={routineId} />}
  </SafeArea>;
}

function Loaded({ id }: { id: string }) {
  const router = useRouter();
  const { data, isPending, isError, refetch } = useRoutines();
  const [editing, setEditing] = useState(false);
  const routine = data?.find((item) => item.id === id);
  if (routine && editing) return <RoutineEditor routine={routine} botId={routine.botId} onDone={() => setEditing(false)} />;
  if (routine) return <Details routine={routine} onEdit={() => setEditing(true)} />;
  return <>
    <ScreenHeader title="Routine" back={() => router.back()} />
    <View className="gap-3 px-5">
      {isPending ? <Skeleton label="Loading routine" layout="routine" /> : <>
        <Text accessibilityRole="alert" className="text-muted-foreground">{isError ? "Could not load this routine." : "This routine no longer exists."}</Text>
        {isError && <Button label="Retry" secondary onPress={() => { void refetch(); }} />}
      </>}
    </View>
  </>;
}

function Details({ routine, onEdit }: { routine: Schedule; onEdit: () => void }) {
  const router = useRouter();
  const { request } = useSession();
  const changed = useRoutinesChanged();
  const runs = useRoutineRuns(routine.id);
  const [busy, setBusy] = useState(false);
  const [pulled, setPulled] = useState(false);
  const [message, setMessage] = useState<{ error: boolean; text: string }>();
  const openChat = (threadId: string) => router.push({ pathname: "/chat/[threadId]", params: { threadId } });

  async function act(work: () => Promise<string | undefined>) {
    if (busy) return;
    setBusy(true);
    setMessage(undefined);
    try { const text = await work(); await changed(); if (text) setMessage({ error: false, text }); }
    catch (cause) { setMessage({ error: true, text: routineFailure(cause) }); }
    finally { setBusy(false); }
  }
  const run = () => act(async () => "channelId" in await runRoutine(request, routine.id) ? "Posted in the group." : "Started.");
  const remove = () => Alert.alert(`Delete ${routine.name}?`, "It stops running. Its past chats stay.", [
    { text: "Cancel", style: "cancel" },
    { text: "Delete", style: "destructive", onPress: () => { void act(async () => { await deleteRoutine(request, routine.id); router.back(); return undefined; }); } },
  ]);
  const rows = runs.data?.pages.flatMap((page) => page.runs) ?? [];

  return <>
    <ScreenHeader title={routine.name} back={() => router.back()} />
    <ScrollView contentContainerClassName="gap-4 px-4 pb-6" refreshControl={<RefreshControl refreshing={pulled} onRefresh={() => { setPulled(true); void runs.refetch().finally(() => setPulled(false)); }} />}>
      <RoutineRow routine={routine} onOpen={routine.managed ? () => undefined : onEdit} />
      <Text className="px-1 text-foreground">{routine.prompt}</Text>
      {message && <Text accessibilityRole={message.error ? "alert" : undefined} accessibilityLiveRegion="polite"
        className={`px-1 ${message.error ? "text-destructive" : "text-muted-foreground"}`}>{message.text}</Text>}
      {!routine.managed && <>
        <Button label={busy ? "Working…" : "Run now"} testID="routine-run" disabled={busy} onPress={() => { void run(); }} />
        <RowGroup>
          <Row icon="settings" label="Edit routine" detail={routineSummary(routine)} testID="routine-edit" disabled={busy} onPress={onEdit} />
          <Row icon="close" label="Delete routine" destructive disabled={busy} onPress={remove} />
        </RowGroup>
      </>}
      {!routine.channelId && <View className="gap-1">
        <Text accessibilityRole="header" className="px-1 text-sm font-semibold text-muted-foreground">Runs</Text>
        {showInitialLoading({ isPending: runs.isPending, refreshing: pulled }) && <Skeleton label="Loading runs" layout="runs" />}
        {runs.isError && <Text accessibilityRole="alert" className="px-1 text-destructive">Could not load the runs. Pull down to try again.</Text>}
        {runs.data && !rows.length && <Text className="px-1 text-muted-foreground">No runs yet.</Text>}
        {rows.map((item) => <Pressable key={item.runId} accessibilityRole="button" onPress={() => openChat(item.threadId)}
          className="min-h-14 justify-center rounded-lg px-1 py-2 active:bg-muted">
          <Text className="text-foreground">{runOutcome(item)}</Text>
          <Text className="text-sm text-muted-foreground">{new Date(item.scheduledFor).toLocaleString()}</Text>
          {item.error && <Text numberOfLines={3} className="text-sm text-destructive">{item.error}</Text>}
        </Pressable>)}
        {runs.hasNextPage && <Button label={runs.isFetchingNextPage ? "Loading…" : "Load older runs"} secondary disabled={runs.isFetchingNextPage}
          onPress={() => { void runs.fetchNextPage(); }} />}
      </View>}
    </ScrollView>
  </>;
}

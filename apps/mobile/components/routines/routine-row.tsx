import { routinePauseText, routineSummary } from "@ownbot/client-core";
import type { Schedule } from "@ownbot/contracts";
import { useState } from "react";
import { Pressable, Switch, View } from "react-native";
import { Text } from "../shared/text";
import { enableRoutine, routineFailure } from "../../lib/routines/api";
import { useRoutinesChanged } from "../../lib/routines/queries";
import { useSession } from "../../lib/session/session";

export function nextRun(routine: Schedule) {
  if (routine.pauseReason) return routinePauseText[routine.pauseReason];
  if (!routine.enabled) return "Paused.";
  return routine.nextRunAt ? `Next run ${new Date(routine.nextRunAt).toLocaleString()}` : "No scheduled run";
}

export function RoutineRow({ routine, onOpen }: { routine: Schedule; onOpen: () => void }) {
  const { request } = useSession();
  const changed = useRoutinesChanged();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  async function enable(enabled: boolean) {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try { await enableRoutine(request, routine.id, enabled); await changed(); }
    catch (cause) { setError(routineFailure(cause)); }
    finally { setBusy(false); }
  }
  return <View className="gap-1 rounded-xl bg-card px-4 py-3">
    <View className="flex-row items-center gap-3">
      <Pressable accessibilityRole="button" accessibilityLabel={`Open routine ${routine.name}`} testID={`routine-${routine.id}`} onPress={onOpen} className="flex-1 active:opacity-70">
        <Text numberOfLines={1} className="text-base font-medium text-foreground">{routine.name}</Text>
        <Text numberOfLines={2} className="text-sm text-muted-foreground">{routineSummary(routine)}</Text>
        <Text numberOfLines={2} className="text-sm text-muted-foreground">{nextRun(routine)}</Text>
      </Pressable>
      {/* Someone else's routine can be paused here, but only its creator can start it again. */}
      <Switch accessibilityLabel={`${routine.name} on`} value={routine.enabled} disabled={busy || (!!routine.managed && !routine.enabled)}
        onValueChange={(enabled) => { void enable(enabled); }} style={{ minWidth: 48, minHeight: 48 }} />
    </View>
    {error && <Text accessibilityRole="alert" className="text-destructive">{error}</Text>}
  </View>;
}

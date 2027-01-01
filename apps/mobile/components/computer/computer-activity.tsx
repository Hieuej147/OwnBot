import { RefreshControl, ScrollView, View } from "react-native";
import { Text } from "../shared/text";
import { showInitialLoading } from "../../lib/appearance/initial-loading";
import { useComputerActivity } from "../../lib/computer/queries";
import { Skeleton } from "../shared/skeleton";

export function ComputerActivity({ botId }: { botId: string }) {
  const query = useComputerActivity(botId);
  const { data, isError, isRefetching, refetch } = query;
  return <ScrollView contentContainerClassName="gap-3 px-4 py-3" refreshControl={<RefreshControl refreshing={isRefetching} onRefresh={() => { void refetch(); }} />}>
    {showInitialLoading(query) && <Skeleton label="Loading activity" layout="activity" />}
    {isError && <Text accessibilityRole="alert" className="text-destructive">Could not load the activity. Pull down to try again.</Text>}
    {data?.items.length === 0 && <Text className="text-muted-foreground">No computer commands yet.</Text>}
    {data?.items.map((item) => <View key={item.id} className="gap-2 rounded-xl bg-card p-3">
      <View className="flex-row flex-wrap justify-between gap-1">
        <Text className="font-medium capitalize text-foreground">{item.status}{item.exitCode != null ? ` (exit ${item.exitCode})` : ""}</Text>
        <Text className="text-sm text-muted-foreground">{new Date(item.createdAt).toLocaleString()}</Text>
      </View>
      {item.command && <Text selectable className="font-mono text-sm text-foreground">{item.command}</Text>}
      {item.output && <Text selectable className="rounded-lg bg-muted p-2 font-mono text-xs text-foreground">{item.output}</Text>}
      {item.truncated && <Text className="text-xs text-muted-foreground">Output truncated</Text>}
    </View>)}
  </ScrollView>;
}

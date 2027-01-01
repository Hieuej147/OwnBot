import { taskStatusLabels } from "@ownbot/client-core";
import type { Task } from "@ownbot/contracts";
import { View } from "react-native";
import { Text } from "../shared/text";

export function TaskWaitingStatus({ status, waiting, note, compact }: {
  status: Task["status"];
  waiting: string;
  note?: string | null;
  compact?: boolean;
}) {
  const numberOfLines = compact ? 1 : undefined;
  return <View>
    {status === "needs_input" && <Text className="text-sm font-medium text-waiting">{taskStatusLabels[status]}</Text>}
    <Text numberOfLines={numberOfLines} ellipsizeMode="tail" className="text-sm font-medium text-waiting">{waiting}</Text>
    {note && <Text numberOfLines={numberOfLines} ellipsizeMode="tail" className="text-sm text-muted-foreground">{note}</Text>}
  </View>;
}

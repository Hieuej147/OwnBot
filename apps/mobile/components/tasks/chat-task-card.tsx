import { taskContinuation } from "@ownbot/client-core";
import { Link } from "expo-router";
import type { TaskReport } from "@ownbot/contracts";
import { View } from "react-native";
import { Text } from "../shared/text";
import { HostResponseError } from "../../lib/api/json";
import { Button } from "../shared/button";
import { TaskStatus } from "./task-components";
import { useTask, useTaskAction, useTaskHost } from "./task-queries";
import { TaskWaitingStatus } from "./task-waiting-status";

const card = "my-1 gap-1.5 rounded-xl border border-border bg-card p-3";

export function ChatTaskCard({ id, historical }: { id: string; historical?: boolean }) {
  const detail = useTask(id);
  const action = useTaskAction();
  const { enabled } = useTaskHost();
  const task = detail.data?.task;
  if (detail.error instanceof HostResponseError && detail.error.status === 404) return <Text className="py-2 text-muted-foreground">Task is no longer available</Text>;
  if (!task) return <Text className="py-2 text-muted-foreground">{detail.isError ? "Could not load this task" : "Loading task…"}</Text>;
  const { waiting, note } = taskContinuation(task);
  return <View className={card}>
    <Link href={{ pathname: "/tasks/[taskId]", params: { taskId: id } }} className="font-semibold text-foreground">{task.title}</Link>
    {waiting ? <TaskWaitingStatus status={task.status} waiting={waiting} note={note} /> : <TaskStatus status={task.status} />}
    {!waiting && note && <Text className="text-muted-foreground">{note}</Text>}
    {waiting && !historical && <View className="flex-row flex-wrap gap-2">
      <Button label="Continue now" testID="task-card-continue" secondary disabled={!enabled || action.isPending}
        onPress={() => action.mutate({ id, input: { action: "continue" } })} />
      <Button label="Stop" testID="task-card-stop" secondary disabled={!enabled || action.isPending}
        onPress={() => action.mutate({ id, input: { action: "stop" } })} />
    </View>}
    {task.state === "saved" && !task.archivedAt && !historical && <View className="self-start">
      <Button label="Start" secondary disabled={!enabled || action.isPending} onPress={() => action.mutate({ id, input: { action: "start" } })} />
    </View>}
    {action.isError && <Text accessibilityRole="alert" className="text-destructive">{waiting ? "Could not update the task." : "Could not start the task."}</Text>}
  </View>;
}

export function ChatTaskReports({ reports }: { reports: readonly TaskReport[] | undefined }) {
  return reports?.map((report) => <View key={report.seq} className={card}>
    <Text className="font-semibold text-foreground">{report.title}</Text>
    <TaskStatus status={report.status} />
    <Text className="text-muted-foreground">{report.preview}</Text>
    <Link href={{ pathname: "/tasks/[taskId]", params: { taskId: report.taskId } }} className="min-h-11 pt-2 font-medium text-foreground underline">Open task</Link>
  </View>);
}

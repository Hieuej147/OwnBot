// Thinking adapted from OpenBot chat-transcript.tsx (MIT, Copyright (c) 2026 CopilotKit).
import { createRunElapsed, RUN_DONE_MS, type RunStatus } from "@ownbot/client-core";
import { useMemo, useSyncExternalStore, type ComponentProps } from "react";
import { Text, View } from "react-native";
import { BotAvatar } from "../shared/bot-avatar";
import { ShimmerText } from "./tool-line";

export function Thinking({ bot, status, startedAt, reduceMotion }: {
  bot: ComponentProps<typeof BotAvatar>["bot"] | undefined;
  status: RunStatus;
  startedAt?: number | undefined;
  reduceMotion: boolean;
}) {
  const { label, motion } = status;
  return <View testID={motion === "done" ? "chat-run-done" : "chat-thinking"} className="flex-row items-center gap-2 py-2">
    {bot && <BotAvatar bot={bot} size={24} motion={reduceMotion ? undefined : motion} duration={motion === "done" ? RUN_DONE_MS : undefined} />}
    {label && <View role="status" accessibilityLiveRegion="polite" className="min-w-0 shrink">
      {motion === "thinking" && !reduceMotion ? <ShimmerText label={label} /> : <Text className="text-sm text-muted-foreground">{label}</Text>}
    </View>}
    {startedAt !== undefined && motion !== "done" && <RunElapsed startedAt={startedAt} withLabel={label !== undefined} />}
  </View>;
}

export function RunErrorNotice({ bot, message, reduceMotion }: {
  bot: ComponentProps<typeof BotAvatar>["bot"] | undefined;
  message: string;
  reduceMotion: boolean;
}) {
  return <View className="flex-row items-start gap-2 py-2">
    {bot && <BotAvatar bot={bot} size={24} motion={reduceMotion ? undefined : "failed"} />}
    <Text accessibilityRole="alert" accessibilityLiveRegion="polite" testID="chat-error" className="min-w-0 shrink text-sm text-destructive">
      {message}
    </Text>
  </View>;
}

export function RunElapsed({ startedAt, withLabel }: { startedAt: number; withLabel: boolean }) {
  const elapsed = useMemo(() => createRunElapsed(startedAt), [startedAt]);
  const time = useSyncExternalStore(elapsed.subscribe, elapsed.getSnapshot, elapsed.getSnapshot);
  return <Text aria-hidden accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
    className="shrink-0 text-sm tabular-nums text-muted-foreground">{withLabel && "· "}{time}</Text>;
}

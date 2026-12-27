// Thinking adapted from OpenBot chat-transcript.tsx (MIT, Copyright (c) 2026 CopilotKit).
import { createRunElapsed, type RunStatus } from "@ownbot/client-core";
import { useMemo, useSyncExternalStore, type ComponentProps } from "react";
import { Text, View } from "react-native";
import { BotAvatar } from "../shared/bot-avatar";
import { ShimmerText } from "./tool-line";

export function Thinking({ bot, status, startedAt, reduceMotion }: {
  bot: ComponentProps<typeof BotAvatar>["bot"] | undefined;
  status: RunStatus;
  startedAt: number;
  reduceMotion: boolean;
}) {
  const { label, motion } = status;
  return <View testID="chat-thinking" className="flex-row items-center gap-2 py-2">
    {bot && <BotAvatar bot={bot} size={24} motion={reduceMotion ? undefined : motion} />}
    {label && <View role="status" accessibilityLiveRegion="polite" className="min-w-0 shrink">
      {motion === "thinking" && !reduceMotion ? <ShimmerText label={label} /> : <Text className="text-sm text-muted-foreground">{label}</Text>}
    </View>}
    <Elapsed startedAt={startedAt} withLabel={label !== undefined} />
  </View>;
}

function Elapsed({ startedAt, withLabel }: { startedAt: number; withLabel: boolean }) {
  const elapsed = useMemo(() => createRunElapsed(startedAt), [startedAt]);
  const time = useSyncExternalStore(elapsed.subscribe, elapsed.getSnapshot, elapsed.getSnapshot);
  return <Text aria-hidden accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
    className="shrink-0 text-sm tabular-nums text-muted-foreground">{withLabel && "· "}{time}</Text>;
}

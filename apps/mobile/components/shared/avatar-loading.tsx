import { useState } from "react";
import { View } from "react-native";
import { Text } from "./text";
import { useLoadingStatus } from "../../lib/appearance/use-loading-status";
import { ownBotAvatar } from "../../lib/avatar/frame";
import type { LoadingMotion } from "../../lib/avatar/loading-motion";
import { BotAvatar } from "./bot-avatar";

export function AvatarLoading({ motion, label, announcement = label, opening = false }: {
  motion: LoadingMotion; label?: string; announcement?: string; opening?: boolean;
}) {
  const [laidOut, setLaidOut] = useState(false);
  const animate = useLoadingStatus(laidOut ? announcement : undefined);
  return <View className={opening ? "flex-1 items-center justify-center bg-background" : "items-center gap-2"}
    onLayout={() => setLaidOut(true)}>
    <BotAvatar bot={ownBotAvatar} size={opening ? 112 : 96} motion={laidOut && animate ? motion : undefined} />
    {label && <Text accessibilityLabel={announcement} className={opening
      ? "absolute inset-x-4 top-1/2 mt-16 text-center text-base text-muted-foreground"
      : "text-center text-sm text-muted-foreground"}>{label}</Text>}
  </View>;
}

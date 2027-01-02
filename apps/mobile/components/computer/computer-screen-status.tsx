import { View } from "react-native";
import { Text } from "../shared/text";
import { Button } from "../shared/button";

export const screenOffMessage = "The bot is working without a screen.";

export function ComputerScreenStatus({ desktopOff, busy, onOpen, onRetry }: {
  desktopOff: boolean;
  busy: boolean;
  onOpen: () => void;
  onRetry?: () => void;
}) {
  return <View className="flex-1 items-center justify-center gap-4 p-5">
    <Text testID="computer-state" accessibilityLiveRegion="polite" className="text-center text-muted-foreground">
      {desktopOff && !busy ? screenOffMessage : "Connecting to screen…"}
    </Text>
    {desktopOff && <Button label="Open screen" testID="computer-open-screen" disabled={busy} onPress={onOpen} />}
    {onRetry && <Button label="Try again" secondary disabled={busy} onPress={onRetry} />}
  </View>;
}

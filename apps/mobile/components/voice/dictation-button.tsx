import { useSyncExternalStore } from "react";
import { Pressable, View } from "react-native";
import { Text } from "../shared/text";
import type { useDictation } from "../../lib/voice/use-voice";
import { Icon } from "../shared/icon";

type Dictation = NonNullable<ReturnType<typeof useDictation>>;

export function DictationButton({ dictation, disabled }: { dictation: Dictation; disabled: boolean }) {
  const { mode } = useSyncExternalStore(dictation.subscribe, dictation.snapshot);
  const active = mode === "opening" || mode === "recording";
  return <Pressable accessibilityRole="button" accessibilityLabel={active ? "Stop recording" : "Dictate message"} testID="chat-dictate"
    disabled={(disabled && !active) || mode === "transcribing"} onPress={() => { if (active) void dictation.stop(); else dictation.start(); }}
    className="size-11 items-center justify-center rounded-full active:bg-muted disabled:opacity-40">
    <Icon name={active ? "stop" : "microphone"} className="text-foreground" />
  </Pressable>;
}

export function DictationStatus({ dictation }: { dictation: Dictation }) {
  const { mode, seconds, error } = useSyncExternalStore(dictation.subscribe, dictation.snapshot);
  if (mode === "idle") return error ? <Text accessibilityRole="alert" className="text-destructive">{error}</Text> : null;
  return <View className="flex-row items-center gap-3">
    <Text accessibilityLiveRegion="polite" className="flex-1 text-muted-foreground">
      {mode === "opening" ? "Opening the microphone…" : mode === "transcribing" ? "Writing it down…" : `Recording… ${seconds} s`}
    </Text>
    <Pressable accessibilityRole="button" onPress={dictation.cancel} className="min-h-11 justify-center px-2 active:opacity-70">
      <Text className="font-medium text-foreground">Cancel</Text>
    </Pressable>
  </View>;
}

import { ComposerPrimitive, useAuiState, type ThreadComposerRuntime } from "@assistant-ui/react-native";
import type { ThreadRecord } from "@ownbot/contracts";
import { useLayoutEffect } from "react";
import { Pressable, View } from "react-native";
import { useThreadWaiting } from "../../lib/approvals/use-thread-waiting";
import { useSessionServices } from "../../lib/session/session-root";
import { useDictation, useVoiceStatus } from "../../lib/voice/use-voice";
import { PendingAnswers } from "../approvals/pending-answers";
import { Icon } from "../shared/icon";
import { DictationButton, DictationStatus } from "../voice/dictation-button";

const button = "min-h-12 min-w-12 items-center justify-center rounded-full bg-primary active:opacity-80 disabled:opacity-50";

export function ChatComposer({ thread, composer, ready, historyVersion, canStop, stop }: {
  thread: ThreadRecord; composer: ThreadComposerRuntime; ready: boolean; historyVersion: number; canStop: boolean; stop: () => void;
}) {
  const running = useAuiState((state) => state.thread.isRunning);
  const empty = useAuiState((state) => state.composer.text.trim() === "");
  const { drafts } = useSessionServices();
  const { awaiting, pending } = useThreadWaiting(thread.id);
  const voice = useVoiceStatus().data?.enabled === true;
  const dictation = useDictation(thread.botId, thread.id, (spoken) => {
    const typed = composer.getState().text.trimEnd();
    composer.setRunConfig({ custom: { voice: true } });
    composer.setText(typed ? `${typed} ${spoken}` : spoken);
  });
  const disabled = !ready || awaiting;

  useLayoutEffect(() => {
    const saved = drafts.get(thread.id);
    if (saved && !composer.getState().text) composer.setText(saved);
    return composer.subscribe(() => {
      const value = composer.getState().text;
      if (value) drafts.set(thread.id, value);
      else {
        drafts.delete(thread.id);
        if (composer.getState().runConfig.custom) composer.setRunConfig({});
      }
    });
  }, [composer, drafts, thread.id]);

  return <View className="shrink gap-2 border-t border-border bg-card p-3">
    <PendingAnswers key={thread.id} thread={thread} {...pending} running={running} ready={ready} historyVersion={historyVersion} />
    {voice && dictation && <DictationStatus dictation={dictation} />}
    <View className="flex-row items-end gap-2">
      <ComposerPrimitive.Input accessibilityLabel="Message" testID="chat-input" placeholder="Message…" multiline
        editable={!disabled && !running} submitMode="none" placeholderTextColorClassName="accent-muted-foreground"
        className="max-h-36 min-h-12 flex-1 rounded-3xl border border-border bg-background px-3.5 py-2.5 text-base text-foreground" />
      {voice && dictation && !running && <DictationButton dictation={dictation} disabled={disabled} />}
      {running ? <Pressable accessibilityRole="button" accessibilityLabel="Stop" accessibilityState={{ disabled: !canStop }}
        testID={canStop ? "chat-stop" : "chat-stop-pending"} onPress={stop} disabled={!canStop}
        className={button}>
        <Icon name="stop" className="text-primary-foreground" size={20} />
      </Pressable> : <ComposerPrimitive.Send disabled={disabled || empty} accessibilityLabel="Send" testID="chat-send"
        accessibilityState={{ disabled: disabled || empty }} className={button}>
        <Icon name="send" className="text-primary-foreground" />
      </ComposerPrimitive.Send>}
    </View>
  </View>;
}

import { ComposerPrimitive, useAuiState, type ThreadComposerRuntime } from "@assistant-ui/react-native";
import { useAgUiInterrupts } from "@assistant-ui/react-ag-ui";
import type { ThreadRecord } from "@ownbot/contracts";
import { useLayoutEffect } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { useTheme } from "../../lib/appearance/theme";
import { isExpired } from "../../lib/approvals/answers";
import { useApprovalInbox, useExpiryClock, useSecretRequests } from "../../lib/approvals/queries";
import { useSessionServices } from "../../lib/session/session-root";
import { PendingAnswers } from "../approvals/pending-answers";
import { Icon } from "../shared/icon";

export function ChatComposer({ thread, composer, ready, historyVersion, canStop, stop }: {
  thread: ThreadRecord; composer: ThreadComposerRuntime; ready: boolean; historyVersion: number; canStop: boolean; stop: () => void;
}) {
  const theme = useTheme();
  const running = useAuiState((state) => state.thread.isRunning);
  const empty = useAuiState((state) => state.composer.text.trim() === "");
  const interrupts = useAgUiInterrupts();
  const { drafts } = useSessionServices();
  const inbox = useApprovalInbox();
  const vault = useSecretRequests();
  const items = inbox.data?.filter((item) => item.threadId === thread.id) ?? [];
  const secrets = vault.data?.filter((item) => item.threadId === thread.id) ?? [];
  const now = useExpiryClock([...items, ...interrupts]);
  const awaiting = items.some((entry) => !isExpired(entry, now)) ||
    interrupts.some((entry) => !isExpired(entry, now)) || secrets.length > 0;
  const disabled = !ready || awaiting;

  useLayoutEffect(() => {
    const saved = drafts.get(thread.id);
    if (saved && !composer.getState().text) composer.setText(saved);
    return composer.subscribe(() => {
      const value = composer.getState().text;
      if (value) drafts.set(thread.id, value);
      else drafts.delete(thread.id);
    });
  }, [composer, drafts, thread.id]);

  return <View style={[styles.dock, { borderColor: theme.border, backgroundColor: theme.card }]}>
    <PendingAnswers key={thread.id} thread={thread} items={items} interrupts={interrupts} secrets={secrets} running={running}
      ready={ready} now={now} historyVersion={historyVersion} unavailable={inbox.isError || vault.isError} />
    <View style={styles.compose}>
      <ComposerPrimitive.Input accessibilityLabel="Message" testID="chat-input" placeholder="Message…" multiline
        editable={!disabled && !running} submitMode="none" placeholderTextColor={theme.secondary}
        style={[styles.input, { color: theme.text, borderColor: theme.border, backgroundColor: theme.background }]} />
      {running ? <Pressable accessibilityRole="button" accessibilityLabel="Stop" accessibilityState={{ disabled: !canStop }}
        testID={canStop ? "chat-stop" : "chat-stop-pending"} onPress={stop} disabled={!canStop}
        style={[styles.button, { backgroundColor: theme.primary, opacity: canStop ? 1 : 0.5 }]}>
        <Icon name="stop" color={theme.onPrimary} size={20} />
      </Pressable> : <ComposerPrimitive.Send disabled={disabled || empty} accessibilityLabel="Send" testID="chat-send"
        accessibilityState={{ disabled: disabled || empty }} style={[styles.button, { backgroundColor: theme.primary, opacity: disabled || empty ? 0.5 : 1 }]}>
        <Icon name="send" color={theme.onPrimary} />
      </ComposerPrimitive.Send>}
    </View>
  </View>;
}

const styles = StyleSheet.create({
  dock: { borderTopWidth: 1, padding: 12, gap: 8, maxHeight: "70%" },
  compose: { flexDirection: "row", alignItems: "flex-end", gap: 8 },
  button: { minWidth: 48, minHeight: 48, borderRadius: 24, alignItems: "center", justifyContent: "center" },
  input: { flex: 1, minHeight: 48, maxHeight: 144, borderWidth: 1, borderRadius: 21, paddingHorizontal: 14, paddingVertical: 10, fontSize: 16 },
});

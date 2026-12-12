import { AssistantRuntimeProvider, ComposerPrimitive, useAuiState } from "@assistant-ui/react-native";
import { useAgUiInterrupts } from "@assistant-ui/react-ag-ui";
import type { ThreadRecord } from "@ownbot/contracts";
import { useEffect, useState } from "react";
import { BackHandler, StyleSheet, Text, View } from "react-native";
import type { HostRequest } from "../../lib/api/host";
import { useTheme } from "../../lib/appearance/theme";
import { useThreadRuntime } from "../../lib/chat/use-thread-runtime";
import { Button, buttonStyle } from "../shared/button";
import { Transcript } from "./transcript";

export function ChatScreen({ thread, request, foreground, onBack }: {
  thread: ThreadRecord;
  request: HostRequest;
  foreground: AbortSignal | undefined;
  onBack: () => void;
}) {
  const theme = useTheme();
  const chat = useThreadRuntime(thread, request, foreground);
  const [samples, setSamples] = useState(false);
  useEffect(() => {
    const back = BackHandler.addEventListener("hardwareBackPress", () => { onBack(); return true; });
    return () => back.remove();
  }, [onBack]);

  return (
    <AssistantRuntimeProvider runtime={chat.runtime}>
      <View style={[styles.header, { borderColor: theme.border }]}>
        <Button label="Back" onPress={onBack} secondary />
        <Text accessibilityRole="header" numberOfLines={1} style={[styles.title, { color: theme.text }]}>{thread.title || "Chat"}</Text>
        {__DEV__ && <Button label={samples ? "Clear samples" : "Show 500 samples"} onPress={() => setSamples(!samples)} secondary />}
      </View>
      <Transcript thread={chat.runtime.thread} samples={samples} />
      {!chat.ready && !chat.error && foreground && (
        <Text accessibilityLiveRegion="polite" style={[styles.notice, { color: theme.secondary }]}>Loading chat…</Text>
      )}
      {chat.error && (
        <View accessibilityRole="alert" accessibilityLiveRegion="polite" testID="chat-error" style={styles.notice}>
          <Text style={{ color: theme.error, fontWeight: "600" }}>{chat.error.title}</Text>
          <Text style={{ color: theme.text }}>{chat.error.hint}</Text>
        </View>
      )}
      <ChatComposer ready={chat.ready} canStop={chat.canStop} stop={() => { void chat.stop(); }} />
    </AssistantRuntimeProvider>
  );
}

function ChatComposer({ ready, canStop, stop }: { ready: boolean; canStop: boolean; stop: () => void }) {
  const theme = useTheme();
  const running = useAuiState((state) => state.thread.isRunning);
  const empty = useAuiState((state) => state.composer.text.trim() === "");
  const awaiting = useAgUiInterrupts().length > 0;
  const disabled = !ready || awaiting;
  return (
    <View style={[styles.dock, { borderColor: theme.border, backgroundColor: theme.card }]}>
      {awaiting && <Text testID="approval-notice" accessibilityLiveRegion="polite" style={{ color: theme.text }}>
        Open OwnBot on the web to answer
      </Text>}
      <View style={styles.compose}>
        <ComposerPrimitive.Input accessibilityLabel="Message" testID="chat-input" placeholder="Message…" multiline
          editable={!disabled && !running} submitMode="none" placeholderTextColor={theme.secondary}
          style={[styles.input, { color: theme.text, borderColor: theme.border, backgroundColor: theme.background }]} />
        {running ? <Button label="Stop" testID={canStop ? "chat-stop" : "chat-stop-pending"} onPress={stop} disabled={!canStop} /> : (
          <ComposerPrimitive.Send disabled={disabled || empty} accessibilityLabel="Send" testID="chat-send"
            accessibilityState={{ disabled: disabled || empty }}
            style={[buttonStyle, { backgroundColor: theme.primary, opacity: disabled || empty ? 0.5 : 1 }]}>
            <Text style={{ color: theme.onPrimary, fontWeight: "600" }}>Send</Text>
          </ComposerPrimitive.Send>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  header: { flexDirection: "row", alignItems: "center", gap: 12, padding: 12, borderBottomWidth: 1 },
  title: { flex: 1, fontSize: 18, fontWeight: "600" },
  dock: { borderTopWidth: 1, padding: 12, gap: 10 },
  compose: { flexDirection: "row", alignItems: "flex-end", gap: 8 },
  input: { flex: 1, minHeight: 48, maxHeight: 144, borderWidth: 1, borderRadius: 9, paddingHorizontal: 12, paddingVertical: 10, fontSize: 16 },
  notice: { paddingHorizontal: 16, paddingVertical: 8, gap: 4 },
});

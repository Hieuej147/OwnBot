import { ComposerPrimitive, useAuiState } from "@assistant-ui/react-native";
import { useAgUiInterrupts } from "@assistant-ui/react-ag-ui";
import { StyleSheet, Text, View } from "react-native";
import { useTheme } from "../../lib/appearance/theme";
import { Button, buttonStyle } from "../shared/button";

export function ChatComposer({ ready, canStop, stop }: { ready: boolean; canStop: boolean; stop: () => void }) {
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
  dock: { borderTopWidth: 1, padding: 12, gap: 10 },
  compose: { flexDirection: "row", alignItems: "flex-end", gap: 8 },
  input: { flex: 1, minHeight: 48, maxHeight: 144, borderWidth: 1, borderRadius: 9, paddingHorizontal: 12, paddingVertical: 10, fontSize: 16 },
});

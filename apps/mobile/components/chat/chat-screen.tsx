import { AssistantRuntimeProvider } from "@assistant-ui/react-native";
import type { ThreadRecord } from "@ownbot/contracts";
import { useEffect, useState } from "react";
import { BackHandler, StyleSheet, Text, View } from "react-native";
import type { HostRequest } from "../../lib/api/host";
import { useTheme } from "../../lib/appearance/theme";
import { useThreadRuntime } from "../../lib/chat/use-thread-runtime";
import { Button } from "../shared/button";
import { ChatComposer } from "./chat-composer";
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
      <Transcript thread={chat.runtime.thread} threadId={thread.id} samples={samples} />
      {!chat.ready && !chat.error && foreground && (
        <Text accessibilityLiveRegion="polite" style={[styles.notice, { color: theme.secondary }]}>Loading chat…</Text>
      )}
      {chat.error && (
        <View accessibilityRole="alert" accessibilityLiveRegion="polite" testID="chat-error" style={styles.notice}>
          <Text style={{ color: theme.error, fontWeight: "600" }}>{chat.error.title}</Text>
          <Text style={{ color: theme.text }}>{chat.error.hint}</Text>
        </View>
      )}
      <ChatComposer thread={thread} composer={chat.runtime.thread.composer} ready={chat.ready} historyVersion={chat.historyVersion}
        canStop={chat.canStop} stop={() => { void chat.stop(); }} />
    </AssistantRuntimeProvider>
  );
}

const styles = StyleSheet.create({
  header: { flexDirection: "row", alignItems: "center", gap: 12, padding: 12, borderBottomWidth: 1 },
  title: { flex: 1, fontSize: 18, fontWeight: "600" },
  notice: { paddingHorizontal: 16, paddingVertical: 8, gap: 4 },
});

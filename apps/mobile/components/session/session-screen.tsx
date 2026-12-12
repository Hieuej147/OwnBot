import { BotIdSchema, HostDeviceCreatedSchema, MeResponseSchema, ThreadIdSchema, ThreadResponseSchema, type ThreadRecord } from "@ownbot/contracts";
import { fetch as expoFetch } from "expo/fetch";
import { useCallback, useEffect, useState } from "react";
import { ActivityIndicator, KeyboardAvoidingView, Platform, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { createHostRequest, foregroundRequest, hostOrigin, type HostRequest } from "../../lib/api/host";
import { useForeground } from "../../lib/api/use-foreground";
import { useTheme } from "../../lib/appearance/theme";
import { SessionContentProvider } from "../../lib/chat/session-changes";
import { SessionProvider } from "../../lib/session/session";
import { WaitingList } from "../approvals/waiting-list";
import { ChatScreen } from "../chat/chat-screen";
import { Button } from "../shared/button";

export function SessionScreen() {
  const theme = useTheme();
  const foreground = useForeground();
  const [address, setAddress] = useState("");
  const [deviceKey, setDeviceKey] = useState("");
  const [connection, setConnection] = useState<{ origin: string; request: HostRequest }>();
  const [userId, setUserId] = useState<string>();
  const [id, setId] = useState("");
  const [selected, setSelected] = useState<string>();
  const [thread, setThread] = useState<ThreadRecord>();
  const [error, setError] = useState<string>();
  const request = connection?.request;

  const signOut = useCallback(() => {
    setConnection(undefined);
    setUserId(undefined);
    setSelected(undefined);
    setThread(undefined);
    setId("");
  }, []);

  function connect() {
    try {
      const origin = hostOrigin(address, __DEV__);
      const parsed = HostDeviceCreatedSchema.shape.key.safeParse(deviceKey.trim());
      if (!parsed.success) throw new Error("Enter a valid OwnBot device key.");
      const host = createHostRequest(origin, parsed.data, expoFetch);
      setConnection({ origin, request: async (path, init) => {
        const response = await host(path, init);
        if (response.status === 401 && !init?.signal?.aborted) {
          signOut();
          setError("Access denied. Check your OwnBot device key.");
        }
        return response;
      } });
      setDeviceKey("");
      setError(undefined);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Check the host address and device key.");
    }
  }

  function openChat() {
    const parsed = ThreadIdSchema.safeParse(id.trim());
    setError(parsed.success ? undefined : "Enter an existing chat ID.");
    if (parsed.success) setSelected(parsed.data.toLowerCase());
  }

  function back() {
    setError(undefined);
    setSelected(undefined);
    setThread(undefined);
  }

  useEffect(() => {
    if (!request || !foreground || userId) return;
    const closed = new AbortController();
    const signal = AbortSignal.any([foreground, closed.signal]);
    void (async () => {
      try {
        const response = await foregroundRequest(request, signal)("/api/me");
        if (!response.ok) throw new Error("Could not verify the OwnBot session.");
        const { user } = MeResponseSchema.parse(await response.json());
        if (!signal.aborted) setUserId(user.id);
      } catch {
        if (!signal.aborted) {
          signOut();
          setError("Could not connect. Check the host address and device key.");
        }
      }
    })();
    return () => closed.abort();
  }, [request, foreground, signOut, userId]);

  useEffect(() => {
    if (!request || !selected || thread || !foreground) return;
    const closed = new AbortController();
    const signal = AbortSignal.any([foreground, closed.signal]);
    void (async () => {
      try {
        const response = await foregroundRequest(request, signal)(`/api/threads/${selected}`);
        if (!response.ok) {
          const message = response.status === 404 ? "Chat not found." : response.status === 401 || response.status === 403
            ? "Access denied. Check your OwnBot device key." : "Could not open the chat.";
          if (!signal.aborted) { setSelected(undefined); setError(message); }
          return;
        }
        const { thread: record } = ThreadResponseSchema.parse(await response.json());
        if (record.id !== selected || !BotIdSchema.safeParse(record.botId).success) throw new Error("Invalid chat response.");
        if (!signal.aborted) setThread(record);
      } catch {
        if (!signal.aborted) { setSelected(undefined); setError("Could not open the chat. Check your connection and try again."); }
      }
    })();
    return () => closed.abort();
  }, [foreground, request, selected, thread]);

  const fieldStyle = [styles.field, { backgroundColor: theme.card, color: theme.text, borderColor: theme.border }];
  const screen = (
    <SafeAreaView style={[styles.page, { backgroundColor: theme.background }]}>
      <KeyboardAvoidingView style={styles.page} behavior={Platform.OS === "ios" ? "padding" : undefined}>
        {request && thread ? <ChatScreen thread={thread} request={request} foreground={foreground} onBack={back} /> : (
          <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.form}>
            <Text accessibilityRole="header" style={[styles.title, { color: theme.text }]}>{userId ? "Open a chat" : "Connect to OwnBot"}</Text>
            {userId ? <>
              <WaitingList openChat={(threadId) => { setError(undefined); setId(threadId); setSelected(threadId); }} />
              <Text style={{ color: theme.secondary }}>Chat ID</Text>
              <TextInput value={id} onChangeText={setId} style={fieldStyle} autoCapitalize="none" autoCorrect={false}
                accessibilityLabel="Chat ID" testID="chat-id" enterKeyHint="go" onSubmitEditing={openChat} />
              <Button label="Open chat" testID="open-chat" onPress={openChat} disabled={!!selected} />
              <Button label="Change host" onPress={() => { back(); signOut(); }} secondary />
            </> : <>
              <Text style={{ color: theme.secondary }}>Host address</Text>
              <TextInput value={address} onChangeText={setAddress} style={fieldStyle} autoCapitalize="none" autoCorrect={false}
                keyboardType="url" accessibilityLabel="Host address" testID="host-address" />
              <Text style={{ color: theme.secondary }}>Device key</Text>
              <TextInput value={deviceKey} onChangeText={setDeviceKey} style={fieldStyle} autoCapitalize="none" autoCorrect={false}
                secureTextEntry autoComplete="off" importantForAutofill="no" accessibilityLabel="Device key" testID="device-key" />
              <Button label="Connect" testID="connect" onPress={connect} disabled={!!connection} />
            </>}
            {selected && <ActivityIndicator accessibilityLabel="Opening chat" color={theme.secondary} />}
            {error && <View accessibilityRole="alert"><Text style={{ color: theme.error }}>{error}</Text></View>}
          </ScrollView>
        )}
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
  return connection && userId ? <SessionProvider value={{ ...connection, userId, foreground, signOut }}>
    <SessionContentProvider>{screen}</SessionContentProvider>
  </SessionProvider> : screen;
}

const styles = StyleSheet.create({
  page: { flex: 1 },
  form: { gap: 12, padding: 24, paddingTop: 48, width: "100%", maxWidth: 480, alignSelf: "center" },
  title: { fontSize: 26, fontWeight: "600", marginBottom: 8 },
  field: { borderWidth: 1, borderRadius: 9, minHeight: 48, paddingHorizontal: 12, fontSize: 16 },
});

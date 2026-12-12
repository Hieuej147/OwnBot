import { getStringAsync } from "expo-clipboard";
import { useFocusEffect } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, BackHandler, KeyboardAvoidingView, Linking, Platform, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { hostOrigin } from "../../lib/api/host";
import { useTheme } from "../../lib/appearance/theme";
import { useAuth } from "../../lib/session/session-root";
import { IconButton } from "../inbox/screen-header";
import { BotAvatar } from "../shared/bot-avatar";
import { Button } from "../shared/button";

const logo = { name: "OwnBot", color: "#487965", avatar: { seed: null, shape: "bun", face: "bar", accessory: "leaf" } } as const;

export function SessionScreen() {
  const theme = useTheme();
  const { state, foreground, connect } = useAuth();
  const [address, setAddress] = useState("");
  const [origin, setOrigin] = useState<string>();
  const [deviceKey, setDeviceKey] = useState("");
  const [error, setError] = useState<string>();
  const [working, setWorking] = useState(false);
  const attempt = useRef<AbortController | undefined>(undefined);
  const pasteVersion = useRef(0);
  const back = useCallback(() => {
    attempt.current?.abort();
    pasteVersion.current++;
    setDeviceKey("");
    setError(undefined);
    setOrigin(undefined);
  }, []);

  useFocusEffect(useCallback(() => {
    if (!origin) return;
    const listener = BackHandler.addEventListener("hardwareBackPress", () => { back(); return true; });
    return () => listener.remove();
  }, [back, origin]));
  useEffect(() => () => { attempt.current?.abort(); pasteVersion.current++; }, []);

  function proceed() {
    try { setOrigin(hostOrigin(address, __DEV__)); setError(undefined); }
    catch (failure) { setError(failure instanceof Error ? failure.message : "Check the host address."); }
  }

  async function openDevices() {
    if (!origin) return;
    try { await Linking.openURL(`${origin}/settings/devices`); }
    catch { setError("Could not open the browser. Visit your host’s Devices settings to make a key."); }
  }

  async function paste() {
    const version = ++pasteVersion.current;
    try {
      const value = (await getStringAsync()).trim();
      if (version !== pasteVersion.current) return;
      if (value) { setDeviceKey(value); setError(undefined); }
      else setError("Copy a device key from OwnBot settings first.");
    } catch { if (version === pasteVersion.current) setError("Could not read the clipboard. Paste into the device key field."); }
  }

  async function submit() {
    if (!origin || !foreground || foreground.aborted || attempt.current) return;
    const current = new AbortController();
    attempt.current = current;
    pasteVersion.current++;
    setWorking(true);
    setError(undefined);
    try {
      await connect(origin, deviceKey, current.signal);
      if (!current.signal.aborted) setDeviceKey("");
    } catch (failure) {
      if (!current.signal.aborted) setError(foreground.aborted ? "Connection paused. Tap Connect to try again." :
        failure instanceof Error ? failure.message : "Could not sign in. Try again.");
    } finally {
      if (attempt.current === current) { attempt.current = undefined; setWorking(false); }
    }
  }

  const fieldStyle = [styles.field, { color: theme.text, backgroundColor: theme.card, borderColor: theme.border }];
  const notice = error ?? (state.status === "signed-out" ? state.notice : undefined);
  return (
    <SafeAreaView style={[styles.page, { backgroundColor: theme.background }]}>
      <KeyboardAvoidingView style={styles.page} behavior={Platform.OS === "ios" ? "padding" : undefined}>
        <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.scroll}>
          <View style={styles.form}>
            {origin && <View style={styles.back}><IconButton icon="back" label="Back to host address" onPress={back} /></View>}
            <View style={styles.brand}>
              <BotAvatar bot={logo} size={96} animated />
              <Text accessibilityRole="header" style={[styles.title, { color: theme.text }]}>Connect to OwnBot</Text>
              <Text style={[styles.info, { color: theme.secondary }]}>{origin ?? "Enter the address of your OwnBot host."}</Text>
            </View>
            {origin ? <>
              <Button label="Open device settings" secondary onPress={() => { void openDevices(); }} />
              <Text style={[styles.help, { color: theme.secondary }]}>Create a device key on your host, then paste it here.</Text>
              <Text style={[styles.label, { color: theme.text }]}>Device key</Text>
              <TextInput value={deviceKey} onChangeText={setDeviceKey} style={fieldStyle}
                autoCapitalize="none" autoCorrect={false} secureTextEntry autoComplete="off" importantForAutofill="no"
                accessibilityLabel="Device key" testID="device-key" enterKeyHint="go" onSubmitEditing={() => { void submit(); }} />
              <Button label="Paste device key" secondary onPress={() => { void paste(); }} disabled={working} />
              <Button label={working ? "Connecting…" : "Connect"} testID="connect" onPress={() => { void submit(); }} disabled={working || !foreground} />
            </> : <>
              <Text style={[styles.label, { color: theme.text }]}>Host address</Text>
              <TextInput value={address} onChangeText={setAddress} style={fieldStyle} autoCapitalize="none" autoCorrect={false}
                keyboardType="url" accessibilityLabel="Host address" testID="host-address" placeholder="https://ownbot.example"
                placeholderTextColor={theme.secondary} enterKeyHint="next" onSubmitEditing={proceed} />
              <Button label="Continue" testID="host-continue" onPress={proceed} />
            </>}
            {working && <ActivityIndicator accessibilityLabel="Verifying device key" color={theme.secondary} />}
            {notice && <Text accessibilityRole="alert" accessibilityLiveRegion="polite" style={{ color: theme.error }}>{notice}</Text>}
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1 }, scroll: { flexGrow: 1, justifyContent: "center", padding: 24 },
  form: { width: "100%", maxWidth: 420, alignSelf: "center", gap: 12 },
  brand: { alignItems: "center", gap: 8, paddingBottom: 16 }, back: { alignSelf: "flex-start" },
  title: { fontSize: 29, fontWeight: "700", textAlign: "center" }, info: { fontSize: 16, textAlign: "center" },
  help: { fontSize: 15, paddingVertical: 4 }, label: { fontSize: 15, fontWeight: "600" },
  field: { borderWidth: 1, borderRadius: 10, minHeight: 48, paddingHorizontal: 12, fontSize: 16 },
});

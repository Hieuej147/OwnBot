import { getStringAsync } from "expo-clipboard";
import { useFocusEffect } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, BackHandler, KeyboardAvoidingView, Linking, Platform, ScrollView, Text, TextInput, View } from "react-native";
import { hostOrigin } from "../../lib/api/host";
import { useAuth } from "../../lib/session/session-root";
import { IconButton } from "../inbox/screen-header";
import { BotAvatar } from "../shared/bot-avatar";
import { Button } from "../shared/button";
import { SafeArea } from "../shared/safe-area";

const field = "min-h-12 rounded-lg border border-border bg-card px-3 text-base text-foreground";
const logo = { name: "OwnBot", color: "#487965", avatar: { seed: null, shape: "bun", face: "bar", accessory: "leaf" } } as const;

export function SessionScreen() {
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

  const notice = error ?? (state.status === "signed-out" ? state.notice : undefined);
  return (
    <SafeArea className="flex-1 bg-background">
      <KeyboardAvoidingView className="flex-1" behavior={Platform.OS === "ios" ? "padding" : undefined}>
        <ScrollView keyboardShouldPersistTaps="handled" contentContainerClassName="grow justify-center p-6">
          <View className="w-full max-w-105 gap-3 self-center">
            {origin && <View className="self-start"><IconButton icon="back" label="Back to host address" onPress={back} /></View>}
            <View className="items-center gap-2 pb-4">
              <BotAvatar bot={logo} size={96} animated />
              <Text accessibilityRole="header" className="text-center text-3xl font-bold text-foreground">Connect to OwnBot</Text>
              <Text className="text-center text-base text-muted-foreground">{origin ?? "Enter the address of your OwnBot host."}</Text>
            </View>
            {origin ? <>
              <Button label="Open device settings" secondary onPress={() => { void openDevices(); }} />
              <Text className="py-1 text-muted-foreground">Create a device key on your host, then paste it here.</Text>
              <Text className="font-semibold text-foreground">Device key</Text>
              <TextInput value={deviceKey} onChangeText={setDeviceKey} className={field}
                autoCapitalize="none" autoCorrect={false} secureTextEntry autoComplete="off" importantForAutofill="no"
                accessibilityLabel="Device key" testID="device-key" enterKeyHint="go" onSubmitEditing={() => { void submit(); }} />
              <Button label="Paste device key" secondary onPress={() => { void paste(); }} disabled={working} />
              <Button label={working ? "Connecting…" : "Connect"} testID="connect" onPress={() => { void submit(); }} disabled={working || !foreground} />
            </> : <>
              <Text className="font-semibold text-foreground">Host address</Text>
              <TextInput value={address} onChangeText={setAddress} className={field} autoCapitalize="none" autoCorrect={false}
                keyboardType="url" accessibilityLabel="Host address" testID="host-address" placeholder="https://ownbot.example"
                placeholderTextColorClassName="accent-muted-foreground" enterKeyHint="next" onSubmitEditing={proceed} />
              <Button label="Continue" testID="host-continue" onPress={proceed} />
            </>}
            {working && <ActivityIndicator accessibilityLabel="Verifying device key" colorClassName="accent-muted-foreground" />}
            {notice && <Text accessibilityRole="alert" accessibilityLiveRegion="polite" className="text-destructive">{notice}</Text>}
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeArea>
  );
}

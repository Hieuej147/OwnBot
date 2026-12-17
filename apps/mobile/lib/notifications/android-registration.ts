import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";

const key = "ownbot.android-push-registration.v1";
let pending = Promise.resolve();

function serialize(write: () => Promise<void>) {
  const result = pending.then(write);
  pending = result.catch(() => undefined);
  return result;
}

export async function readAndroidRegistration() {
  await pending;
  return SecureStore.getItemAsync(key);
}

export function saveAndroidRegistration(id: string, signal: AbortSignal) {
  return serialize(async () => {
    if (!signal.aborted) await SecureStore.setItemAsync(key, id);
  });
}

export function clearAndroidRegistration(signal?: AbortSignal) {
  return serialize(async () => {
    if (Platform.OS === "android" && !signal?.aborted) await SecureStore.deleteItemAsync(key);
  });
}

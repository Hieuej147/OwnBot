import * as SecureStore from "expo-secure-store";

const key = "ownbot.device-session.v1";
const options = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };

export const deviceSessionStorage = {
  read: () => SecureStore.getItemAsync(key, options),
  write: (value: string) => SecureStore.setItemAsync(key, value, options),
  erase: () => SecureStore.deleteItemAsync(key, options),
};

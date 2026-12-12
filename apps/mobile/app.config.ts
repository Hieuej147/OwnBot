import type { ExpoConfig } from "expo/config";

const config: ExpoConfig = {
  name: "OwnBot",
  slug: "ownbot",
  version: "0.0.0",
  scheme: "ownbot",
  userInterfaceStyle: "automatic",
  updates: { enabled: false, checkAutomatically: "NEVER" },
  android: {
    package: "run.ownbot.mobile",
    softwareKeyboardLayoutMode: "resize",
    allowBackup: false,
  },
  ios: { bundleIdentifier: "run.ownbot.mobile" },
  plugins: ["expo-router"],
};

export default config;

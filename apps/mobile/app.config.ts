import type { ExpoConfig } from "expo/config";

const projectId = process.env.OWNBOT_EXPO_PROJECT_ID?.trim();
const googleServicesFile = process.env.OWNBOT_ANDROID_GOOGLE_SERVICES_FILE?.trim();
const iosPush = Boolean(projectId) && process.env.OWNBOT_IOS_PUSH_ENABLED === "true";

const config: ExpoConfig = {
  name: "OwnBot",
  slug: "ownbot",
  version: "0.1.0",
  scheme: "ownbot",
  userInterfaceStyle: "automatic",
  updates: { enabled: false, checkAutomatically: "NEVER" },
  android: {
    package: "run.ownbot.mobile",
    versionCode: 1,
    ...(googleServicesFile ? { googleServicesFile } : {}),
    softwareKeyboardLayoutMode: "resize",
    allowBackup: false,
  },
  ios: { bundleIdentifier: "run.ownbot.mobile" },
  extra: {
    ownbotPush: { projectId, android: Boolean(projectId && googleServicesFile), ios: iosPush },
  },
  plugins: [
    "expo-router",
    ["expo-secure-store", { configureAndroidBackup: false, faceIDPermission: false }],
    "@react-native-community/datetimepicker",
    ["expo-notifications", { defaultChannel: "ownbot", enableRemoteNotifications: iosPush, mode: "production" }],
    "./plugins/with-release-signing.cjs",
  ],
};

export default config;

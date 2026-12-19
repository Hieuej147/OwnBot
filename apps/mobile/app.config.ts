import type { ExpoConfig } from "expo/config";
import type { Props as SplashConfig } from "expo-splash-screen/plugin";

const projectId = process.env.OWNBOT_EXPO_PROJECT_ID?.trim();
const googleServicesFile = process.env.OWNBOT_ANDROID_GOOGLE_SERVICES_FILE?.trim();
const iosPush = Boolean(projectId) && process.env.OWNBOT_IOS_PUSH_ENABLED === "true";

// Native colors mirror the background tokens in global.css.
const splash = {
  backgroundColor: "#f6f5f1",
  image: "./assets/splash-light.png",
  imageWidth: 112,
  resizeMode: "contain",
  dark: { backgroundColor: "#171614", image: "./assets/splash-dark.png" },
} satisfies SplashConfig;

const config: ExpoConfig = {
  name: "OwnBot",
  slug: "ownbot",
  version: "0.2.0",
  scheme: "ownbot",
  icon: "./assets/icon.png",
  userInterfaceStyle: "automatic",
  updates: { enabled: false, checkAutomatically: "NEVER" },
  android: {
    package: "run.ownbot.mobile",
    versionCode: 2,
    adaptiveIcon: { foregroundImage: "./assets/icon-foreground.png", monochromeImage: "./assets/icon-monochrome.png", backgroundColor: splash.backgroundColor },
    ...(googleServicesFile ? { googleServicesFile } : {}),
    softwareKeyboardLayoutMode: "resize",
    allowBackup: false,
    blockedPermissions: ["android.permission.READ_EXTERNAL_STORAGE", "android.permission.WRITE_EXTERNAL_STORAGE",
      "android.permission.READ_MEDIA_IMAGES", "android.permission.READ_MEDIA_VIDEO", "android.permission.READ_MEDIA_AUDIO"],
  },
  ios: { bundleIdentifier: "run.ownbot.mobile" },
  extra: {
    ownbotPush: { projectId, android: Boolean(projectId && googleServicesFile), ios: iosPush },
  },
  plugins: [
    ["expo-splash-screen", splash],
    "expo-router",
    ["expo-secure-store", { configureAndroidBackup: false, faceIDPermission: false }],
    "@react-native-community/datetimepicker",
    ["expo-image-picker", { photosPermission: "OwnBot uses the photos you choose as chat attachments.",
      cameraPermission: "OwnBot uses the camera to take a photo for your chat.",
      microphonePermission: "OwnBot uses the microphone for dictation and voice calls with your bots." }],
    // Voice works only while the app is open, so it needs no background service.
    ["expo-audio", { microphonePermission: "OwnBot uses the microphone for dictation and voice calls with your bots.",
      enableBackgroundPlayback: false, enableBackgroundRecording: false }],
    ["expo-notifications", { icon: "./assets/notification-icon.png", color: "#4a7a64", defaultChannel: "messages", enableRemoteNotifications: iosPush, mode: "production" }],
    "./plugins/with-release-signing.cjs",
  ],
};

export default config;

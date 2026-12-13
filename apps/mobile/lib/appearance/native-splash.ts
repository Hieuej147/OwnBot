import { isRunningInExpoGo } from "expo";
import * as SplashScreen from "expo-splash-screen";
import { Platform } from "react-native";

// Expo Router otherwise releases the splash when its navigation container mounts.
void SplashScreen.preventAutoHideAsync().catch(() => undefined);
if (Platform.OS === "android" && !isRunningInExpoGo()) SplashScreen.setOptions({ duration: 0 });

let hidden = false;
export function hideNativeSplash() {
  if (hidden) return;
  SplashScreen.hide();
  hidden = true;
}

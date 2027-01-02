import "../global.css";
import { ErrorBoundary as RouterErrorBoundary, Stack, useIsFocused, useNavigationContainerRef, usePathname, useRouter, type ErrorBoundaryProps } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { KeyboardAvoidingView as NativeKeyboardAvoidingView, KeyboardProvider } from "react-native-keyboard-controller";
import { withUniwind } from "uniwind";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { hideNativeSplash } from "../lib/appearance/native-splash";
import { useTheme } from "../lib/appearance/theme";
import { useReducedMotion } from "../lib/avatar/use-reduced-motion";
import { pendingChatLink } from "../lib/inbox/chat-link";
import { openNotificationTarget, shownTargetChange, type NotificationTarget } from "../lib/notifications/link";
import { MobilePushProvider } from "../lib/notifications/push";
import { SessionRoot, useAuth, useSessionServices } from "../lib/session/session-root";

export const unstable_settings = { anchor: "index" };

const KeyboardAvoidingView = withUniwind(NativeKeyboardAvoidingView);

function ScreenFrame({ children }: { children: ReactNode }) {
  const focused = useIsFocused();
  const laidOut = useRef(false);
  useEffect(() => { if (focused && laidOut.current) hideNativeSplash(); }, [focused]);

  return <View className="flex-1" onLayout={({ nativeEvent: { layout } }) => {
    laidOut.current = layout.width > 0 && layout.height > 0;
    if (focused && laidOut.current) hideNativeSplash();
  }}>{children}</View>;
}

function Routes() {
  const theme = useTheme();
  const reducedMotion = useReducedMotion();
  const { state } = useAuth();
  const router = useRouter();
  const navigation = useNavigationContainerRef();
  const path = usePathname();
  const openTarget = useMemo(() => openNotificationTarget(path), [path]);
  const services = useSessionServices();
  const [notification, setNotification] = useState<NotificationTarget>();
  const pending = useSyncExternalStore(pendingChatLink.subscribe, pendingChatLink.current);
  const signedIn = state.status === "signed-in";
  useEffect(() => {
    if (!signedIn || !pending) return;
    function open() {
      if (!navigation.isReady()) return;
      const threadId = pendingChatLink.take();
      if (threadId) router.navigate({ pathname: "/chat/[threadId]", params: { threadId } }, { withAnchor: true });
    }
    if (navigation.isReady()) open();
    else return navigation.addListener("state", open);
  }, [navigation, pending, router, signedIn]);
  useEffect(() => {
    if (!notification) return;
    if (!signedIn) { setNotification(undefined); return; }
    const target = notification;
    function open() {
      if (!navigation.isReady()) return;
      setNotification(undefined);
      // The screen already shown stays put, so it refreshes instead of waiting for the change feed.
      const shown = shownTargetChange(target, openTarget);
      if (shown) { services?.changes.publish(shown); return; }
      if ("groupId" in target) router.navigate({ pathname: "/group/[groupId]", params: target }, { withAnchor: true });
      else if ("taskId" in target) router.navigate({ pathname: "/tasks/[taskId]", params: target }, { withAnchor: true });
      else router.navigate({ pathname: "/chat/[threadId]", params: target }, { withAnchor: true });
    }
    if (navigation.isReady()) open();
    else return navigation.addListener("state", open);
  }, [navigation, notification, openTarget, router, services, signedIn]);

  return (
    <MobilePushProvider session={signedIn ? state.session : undefined} signedOut={state.status === "signed-out"} openTarget={openTarget} onOpen={setNotification}>
      <StatusBar style="auto" />
      <Stack screenLayout={({ children }) => <ScreenFrame>{children}</ScreenFrame>}
        screenOptions={{ headerShown: false, animation: reducedMotion ? "none" : "default", contentStyle: { backgroundColor: theme.background } }}>
        {/* The home route also renders sign-in, so resolving startup updates the same native screen. */}
        <Stack.Screen name="index" />
        <Stack.Protected guard={signedIn}>
          <Stack.Screen name="chat/[threadId]" />
          <Stack.Screen name="search" />
          <Stack.Screen name="tasks/index" />
          <Stack.Screen name="tasks/[taskId]" />
          <Stack.Screen name="new-chat" />
          <Stack.Screen name="new-bot" />
          <Stack.Screen name="new-group" />
          <Stack.Screen name="group/[groupId]/index" />
          <Stack.Screen name="group/[groupId]/settings" />
          <Stack.Screen name="bot/[botId]/index" />
          <Stack.Screen name="bot/[botId]/[section]" />
          <Stack.Screen name="bot/[botId]/computer" />
          <Stack.Screen name="bot/[botId]/memory" />
          <Stack.Screen name="bot/[botId]/skills" />
          <Stack.Screen name="bot/[botId]/apps" />
          <Stack.Screen name="bot/[botId]/routines/index" />
          <Stack.Screen name="bot/[botId]/routines/[routineId]" />
          <Stack.Screen name="settings/index" />
          <Stack.Screen name="settings/this-phone" />
          <Stack.Screen name="settings/providers/index" />
          <Stack.Screen name="settings/providers/[provider]" />
          <Stack.Screen name="settings/people/index" />
          <Stack.Screen name="settings/people/[person]" />
          <Stack.Screen name="settings/sign-in-activity" />
          <Stack.Screen name="settings/connections" />
          <Stack.Screen name="settings/vault" />
          <Stack.Screen name="settings/archived-groups" />
        </Stack.Protected>
      </Stack>
    </MobilePushProvider>
  );
}

export function ErrorBoundary(props: ErrorBoundaryProps) {
  useEffect(hideNativeSplash, []);
  return <RouterErrorBoundary {...props} />;
}

export default function Layout() {
  const { bottom } = useSafeAreaInsets();
  // Android does not resize an edge-to-edge window for the keyboard, so make room for it here for every screen.
  // Each screen already keeps clear of the system bar, which the keyboard covers.
  return <GestureHandlerRootView style={{ flex: 1 }}>
    <KeyboardProvider>
      <KeyboardAvoidingView className="flex-1 bg-background" behavior="padding" keyboardVerticalOffset={-bottom}><SessionRoot><Routes /></SessionRoot></KeyboardAvoidingView>
    </KeyboardProvider>
  </GestureHandlerRootView>;
}

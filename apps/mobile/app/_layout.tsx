import "../global.css";
import { Stack, useNavigationContainerRef, usePathname, useRouter } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { useEffect, useSyncExternalStore } from "react";
import { KeyboardAvoidingView } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTheme } from "../lib/appearance/theme";
import { parseChatLink, pendingChatLink, redirectChatLink } from "../lib/inbox/chat-link";
import { MobilePushProvider } from "../lib/notifications/push";
import { SessionRoot, useAuth } from "../lib/session/session-root";
import { useReducedMotion } from "../lib/avatar/use-reduced-motion";

export const unstable_settings = { anchor: "index" };

const openChat = (threadId: string) => { redirectChatLink({ path: `/chat/${threadId}`, initial: false }); };

function Routes() {
  const theme = useTheme();
  const reducedMotion = useReducedMotion();
  const { state } = useAuth();
  const router = useRouter();
  const navigation = useNavigationContainerRef();
  const path = usePathname();
  const pending = useSyncExternalStore(pendingChatLink.subscribe, pendingChatLink.current);
  const signedIn = state.status === "signed-in";
  useEffect(() => {
    if (!signedIn || path === "/sign-in" || !pending) return;
    function open() {
      if (!navigation.isReady()) return;
      const threadId = pendingChatLink.take();
      if (threadId) router.navigate({ pathname: "/chat/[threadId]", params: { threadId } }, { withAnchor: true });
    }
    if (navigation.isReady()) open();
    else return navigation.addListener("state", open);
  }, [navigation, path, pending, router, signedIn]);

  return (
    <MobilePushProvider session={signedIn ? state.session : undefined} openThreadId={parseChatLink(path)} onOpen={openChat}>
      <StatusBar style="auto" />
      <Stack screenOptions={{ headerShown: false, animation: reducedMotion ? "none" : "default", contentStyle: { backgroundColor: theme.background } }}>
        <Stack.Protected guard={state.status !== "signed-out"}><Stack.Screen name="index" /></Stack.Protected>
        <Stack.Protected guard={state.status === "signed-out"}><Stack.Screen name="sign-in" /></Stack.Protected>
        <Stack.Protected guard={signedIn}>
          <Stack.Screen name="chat/[threadId]" />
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
          <Stack.Screen name="settings/providers/index" />
          <Stack.Screen name="settings/providers/[provider]" />
          <Stack.Screen name="settings/people" />
          <Stack.Screen name="settings/connections" />
          <Stack.Screen name="settings/vault" />
          <Stack.Screen name="settings/archived-groups" />
        </Stack.Protected>
      </Stack>
    </MobilePushProvider>
  );
}

export default function Layout() {
  const { bottom } = useSafeAreaInsets();
  // Android does not resize an edge-to-edge window for the keyboard, so make room for it here for every screen.
  // Each screen already keeps clear of the system bar, which the keyboard covers.
  return <KeyboardAvoidingView className="flex-1 bg-background" behavior="padding" keyboardVerticalOffset={-bottom}><SessionRoot><Routes /></SessionRoot></KeyboardAvoidingView>;
}

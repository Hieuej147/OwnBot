import { Stack, useNavigationContainerRef, usePathname, useRouter } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { useEffect, useSyncExternalStore } from "react";
import { useTheme } from "../lib/appearance/theme";
import { pendingChatLink } from "../lib/inbox/chat-link";
import { SessionRoot, useAuth } from "../lib/session/session-root";
import { useReducedMotion } from "../lib/avatar/use-reduced-motion";

export const unstable_settings = { initialRouteName: "index" };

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
    <>
      <StatusBar style="auto" />
      <Stack screenOptions={{ headerShown: false, animation: reducedMotion ? "none" : "default", contentStyle: { backgroundColor: theme.background } }}>
        <Stack.Protected guard={state.status !== "signed-out"}><Stack.Screen name="index" /></Stack.Protected>
        <Stack.Protected guard={state.status === "signed-out"}><Stack.Screen name="sign-in" /></Stack.Protected>
        <Stack.Protected guard={signedIn}>
          <Stack.Screen name="chat/[threadId]" />
          <Stack.Screen name="new-chat" />
          <Stack.Screen name="settings" />
        </Stack.Protected>
      </Stack>
    </>
  );
}

export default function Layout() {
  return <SessionRoot><Routes /></SessionRoot>;
}

import type { ScreenSession } from "@ownbot/contracts";
import { useEffect, useRef, useState } from "react";
import { View } from "react-native";
import { Text } from "../shared/text";
import { WebView, type WebViewMessageEvent } from "react-native-webview";
import { screenSource } from "../../lib/computer/screen-session";
import { useSession } from "../../lib/session/session";
import { Button } from "../shared/button";

const CONNECT_MS = 15_000;
/** The host's page reports its connection to its parent window. Here that is the page itself. */
const listen = `window.addEventListener("message", (event) => {
  if (event.source === window && typeof event.data?.ownbotScreen === "string") window.ReactNativeWebView.postMessage(event.data.ownbotScreen);
}); true;`;
const allowInput = (on: boolean) => `window.postMessage({ ownbotScreenInput: ${on} }, "*"); true;`;

/** The live screen of a bot's computer. Touch, the keyboard and paste work only with control. */
export function ComputerView({ session, busy, onRetry }: { session: ScreenSession; busy: boolean; onRetry: () => void }) {
  const { origin } = useSession();
  const view = useRef<WebView<object>>(null);
  const [connection, setConnection] = useState<"connecting" | "connected" | "failed">("connecting");
  const uri = screenSource(session, origin);
  const control = session.mode === "control";
  useEffect(() => {
    const timer = setTimeout(() => setConnection((now) => now === "connecting" ? "failed" : now), CONNECT_MS);
    return () => clearTimeout(timer);
  }, []);
  function receive({ nativeEvent }: WebViewMessageEvent) {
    if (nativeEvent.data === "connected") {
      setConnection("connected");
      view.current?.injectJavaScript(allowInput(control));
      // The page handles every touch itself, so Android never focuses the view. Without focus the keyboard stays closed.
      if (control) view.current?.requestFocus();
    } else if (nativeEvent.data === "disconnected") setConnection("failed");
  }
  if (!uri) return <View className="flex-1 items-center justify-center bg-muted p-5">
    <Text accessibilityRole="alert" className="text-center text-foreground">This host shows its screens at another address. Sign in with that address to see the computer here.</Text>
  </View>;
  return <View className="flex-1 bg-black">
    <View className="flex-1" pointerEvents={control ? "auto" : "none"}>
      <WebView<object> ref={view} source={{ uri }} accessibilityLabel="Bot computer screen" testID="computer-screen" injectedJavaScriptBeforeContentLoaded={listen}
        onMessage={receive} onError={() => setConnection("failed")} onHttpError={() => setConnection("failed")}
        originWhitelist={[new URL(uri).origin]} onShouldStartLoadWithRequest={({ url }) => url === uri}
        javaScriptEnabled domStorageEnabled={false} cacheEnabled={false} incognito thirdPartyCookiesEnabled={false} sharedCookiesEnabled={false}
        allowFileAccess={false} geolocationEnabled={false} setSupportMultipleWindows={false} javaScriptCanOpenWindowsAutomatically={false}
        mixedContentMode="never" webviewDebuggingEnabled={false} allowsLinkPreview={false} scrollEnabled={false} bounces={false} overScrollMode="never"
        keyboardDisplayRequiresUserAction={false} hideKeyboardAccessoryView style={{ backgroundColor: "#000" }} />
    </View>
    {connection === "connecting" && <Text accessibilityLiveRegion="polite" className="absolute inset-x-0 top-0 bg-black/70 px-3 py-2 text-center text-white">Connecting to screen…</Text>}
    {connection === "failed" && <View className="absolute inset-0 items-center justify-center gap-3 bg-background p-5">
      <Text accessibilityRole="alert" className="text-foreground">The screen connection closed.</Text>
      <Button label="Retry" secondary disabled={busy} onPress={onRetry} />
    </View>}
  </View>;
}

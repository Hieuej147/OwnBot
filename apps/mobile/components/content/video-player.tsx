import { VIDEO_EMBED_ORIGINS } from "@ownbot/client-core";
import Constants from "expo-constants";
import { View } from "react-native";
import { WebView } from "react-native-webview";
import { openHttp, WebLink } from "./primitives";

// YouTube refuses to play an embed whose request names no app (error 153). Apps name themselves by package ID.
const headers = { Referer: `https://${Constants.expoConfig?.android?.package ?? Constants.expoConfig?.ios?.bundleIdentifier ?? "run.ownbot.mobile"}/` };
const playerOrigin = (url: string) => VIDEO_EMBED_ORIGINS.some((origin) => url === origin || url.startsWith(`${origin}/`));

/** A YouTube or Vimeo player. Links that leave the player open in the browser. */
export function VideoPlayer({ embed, url }: { embed: string; url: string }) {
  const stayInPlayer = ({ url: next, isTopFrame }: { url: string; isTopFrame?: boolean }) => {
    if (isTopFrame === false || playerOrigin(next) || next === "about:blank") return true;
    if (/^https?:\/\//.test(next)) openHttp(next);
    return false;
  };
  return <View className="gap-1">
    <View className="overflow-hidden rounded-md bg-black" style={{ width: "100%", aspectRatio: 16 / 9 }}>
      <WebView source={{ uri: embed, headers }} accessibilityLabel="Video" onShouldStartLoadWithRequest={stayInPlayer}
        allowsInlineMediaPlayback allowsFullscreenVideo mediaPlaybackRequiresUserAction
        setSupportMultipleWindows={false} javaScriptCanOpenWindowsAutomatically={false} geolocationEnabled={false}
        allowFileAccess={false} thirdPartyCookiesEnabled={false} sharedCookiesEnabled={false} incognito
        mixedContentMode="never" webviewDebuggingEnabled={false} style={{ backgroundColor: "black" }} />
    </View>
    <WebLink label="Open video" url={url} />
  </View>;
}

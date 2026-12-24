import { HTML_PAGE_REPLY_INTERVAL_MS, readCustomPageValue } from "@ownbot/client-core";
import type { A2uiActionValue } from "@ownbot/contracts";
import { useAui } from "@assistant-ui/react-native";
import { uuid } from "expo";
import { useEffect, useMemo, useRef, useState } from "react";
import { Text, useColorScheme, View } from "react-native";
import { WebView, type WebViewMessageEvent } from "react-native-webview";
import { usePageTheme } from "../../lib/appearance/theme";
import { useBotRecords } from "../../lib/bots/queries";
import { usePageMedia } from "../../lib/content/page-media";
import { pageShell, readShellMessage, tellPage } from "../../lib/content/page-shell";
import { Button } from "../shared/button";
import { openHttp } from "./primitives";

const onlyTheShell = ({ url }: { url: string }) => url === "about:blank" || url === "about:srcdoc";

/** A page or custom block written by a bot, kept apart from the app and the host. */
export function HtmlView({ title, html, revision, height: initialHeight, visible, fallback, mediaIds, large, inline, unavailable, custom, botId, onReply }: {
  title: string; html: string | undefined; revision: number; height: number | undefined; visible: boolean; fallback: string;
  mediaIds?: readonly string[] | undefined; large?: boolean; inline?: boolean; unavailable?: boolean; botId?: string | undefined; onReply?: () => void;
  custom?: { data: unknown; value: A2uiActionValue | undefined; onValue: ((value: A2uiActionValue) => void) | undefined };
}) {
  const aui = useAui();
  const theme = usePageTheme();
  const scheme: "light" | "dark" = useColorScheme() === "dark" ? "dark" : "light";
  const firstScheme = useRef(scheme);
  firstScheme.current = scheme;
  const themeCss = inline ? `${theme}@layer ownbot-base{:root{background:transparent}}` : theme;
  const remoteFiles = useBotRecords().data?.find(({ id }) => id === botId)?.remoteFilesInPages === true;
  const view = useRef<WebView<object>>(null);
  const media = usePageMedia(mediaIds, visible);
  const [height, setHeight] = useState<number>();
  const [link, setLink] = useState<string>();
  const lastReply = useRef(0);
  const firstTheme = useRef(themeCss);
  firstTheme.current = themeCss;
  const withCustom = !!custom;
  const ready = visible && html !== undefined && (!mediaIds?.length || !!media);
  const page = useMemo(() => {
    if (!ready) return undefined;
    const keys = { token: uuid.v4(), media: uuid.v4(), bridge: uuid.v4() };
    return { token: keys.token, source: { html: pageShell({ html, remoteFiles, scheme: firstScheme.current, themeCss: firstTheme.current, media, withCustom, keys }), baseUrl: "about:blank" } };
  }, [html, inline, media, ready, remoteFiles, revision, withCustom]);

  useEffect(() => setLink(undefined), [page]);
  useEffect(() => setHeight(undefined), [revision]);
  useEffect(() => { view.current?.injectJavaScript(tellPage({ type: "theme", css: themeCss })); }, [themeCss]);
  const state = custom && JSON.stringify({ data: custom.data, value: custom.value, editable: !!custom.onValue });
  const sendState = () => { if (state) view.current?.injectJavaScript(tellPage(state)); };
  useEffect(sendState, [state]);

  function receive({ nativeEvent }: WebViewMessageEvent) {
    const message = page && readShellMessage(nativeEvent.data, page.token);
    if (!message) return;
    if (message.type === "height") setHeight(message.height);
    else if (message.type === "link") setLink(message.url);
    else if (message.type === "value") {
      const value = readCustomPageValue(message.json);
      if (value !== undefined) custom?.onValue?.(value);
    } else if (Date.now() - lastReply.current >= HTML_PAGE_REPLY_INTERVAL_MS && !aui.composer().getState().text) {
      // The text only fills the message box. The person still sends it.
      lastReply.current = Date.now();
      aui.composer().setText(message.text);
      onReply?.();
    }
  }

  return <View className={large ? "flex-1" : undefined}>
    {link && <View className="gap-2 py-2">
      <Text selectable numberOfLines={3} className="text-sm text-muted-foreground">{link}</Text>
      <View className="flex-row gap-2">
        <Button label="Open link" onPress={() => { openHttp(link); setLink(undefined); }} />
        <Button label="Dismiss" secondary onPress={() => setLink(undefined)} />
      </View>
    </View>}
    <View className={large ? "flex-1" : "overflow-hidden"} style={large || unavailable ? undefined : { height: height ?? initialHeight ?? 320 }}>
      {page ? <WebView<object> ref={view} key={page.token} source={page.source} accessibilityLabel={title} testID="html-page"
        accessibilityHint={inline ? fallback : undefined}
        onMessage={receive} onLoadEnd={sendState} originWhitelist={["*"]} onShouldStartLoadWithRequest={onlyTheShell}
        // The page may use scripts inside its frame. Everything that reaches the phone or another site stays off.
        javaScriptEnabled domStorageEnabled={false} cacheEnabled={false} incognito thirdPartyCookiesEnabled={false} sharedCookiesEnabled={false}
        allowFileAccess={false} allowFileAccessFromFileURLs={false} allowUniversalAccessFromFileURLs={false} geolocationEnabled={false}
        setSupportMultipleWindows={false} javaScriptCanOpenWindowsAutomatically={false} mixedContentMode="never" webviewDebuggingEnabled={false}
        allowsLinkPreview={false} nestedScrollEnabled overScrollMode="never" style={{ backgroundColor: "transparent" }} />
        : <Text className="text-muted-foreground">{fallback}</Text>}
    </View>
  </View>;
}

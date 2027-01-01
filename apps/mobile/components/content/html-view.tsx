import { HTML_PAGE_REPLY_INTERVAL_MS, readCustomPageValue, htmlVisualHeight } from "@ownbot/client-core";
import { RichUiLinkUrlSchema, type A2uiActionValue, type HtmlPagePreview } from "@ownbot/contracts";
import { useAui } from "@assistant-ui/react-native";
import { uuid } from "expo";
import { useEffect, useMemo, useRef, useState } from "react";
import { Platform, useColorScheme, View } from "react-native";
import { Text } from "../shared/text";
import { WebView, type WebViewMessageEvent } from "react-native-webview";
import { usePageTheme } from "../../lib/appearance/theme";
import { useBotRecords } from "../../lib/bots/queries";
import { usePageMedia } from "../../lib/content/page-media";
import { drawPagePreview, previewShell, pageShell, readShellMessage, tellPage } from "../../lib/content/page-shell";
import { VisualFallback } from "./visual-fallback";
import { askToOpenPageLink } from "./page-link";

export function useDraftReply() {
  const aui = useAui();
  return (text: string) => {
    if (aui.composer().getState().text) return false;
    aui.composer().setText(text);
    return true;
  };
}

export function HtmlPagePreviewView({ page, botId, near }: { page: HtmlPagePreview; botId: string | undefined; near: boolean }) {
  const remoteFiles = useBotRecords().data?.find(({ id }) => id === botId)?.remoteFilesInPages === true;
  const theme = usePageTheme();
  const view = useRef<WebView<object>>(null);
  const draw = () => view.current?.injectJavaScript(drawPagePreview(page.html, remoteFiles, theme));
  useEffect(draw, [page.html, remoteFiles, theme]);
  return <View className="gap-1">
    <View style={{ height: htmlVisualHeight }} pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      {near && <WebView<object> ref={view} source={previewShell} testID="html-page-preview" onLoadEnd={draw}
        originWhitelist={["*"]} onShouldStartLoadWithRequest={onlyTheShell} javaScriptEnabled
        domStorageEnabled={false} cacheEnabled={false} incognito thirdPartyCookiesEnabled={false} sharedCookiesEnabled={false}
        allowFileAccess={false} allowFileAccessFromFileURLs={false} allowUniversalAccessFromFileURLs={false} geolocationEnabled={false}
        setSupportMultipleWindows={false} javaScriptCanOpenWindowsAutomatically={false} mixedContentMode="never" webviewDebuggingEnabled={false}
        allowsLinkPreview={false} scrollEnabled={false} style={{ backgroundColor: "transparent" }} />}
    </View>
    {page.title && <Text className="text-xs text-muted-foreground">{page.title}</Text>}
  </View>;
}

const onlyTheShell = ({ url }: { url: string }) => url === "about:blank" || url === "about:srcdoc";

/** A page or custom block written by a bot, kept apart from the app and the host. */
export function HtmlView({ title, html, revision, height: initialHeight, visible, fallback, mediaIds, large, inline, unavailable, custom, botId, onReply }: {
  title: string; html: string | undefined; revision: number; height: number | undefined; visible: boolean; fallback: string;
  mediaIds?: readonly string[] | undefined; large?: boolean; inline?: boolean; unavailable?: boolean; botId?: string | undefined; onReply?: () => void;
  custom?: { data: unknown; value: A2uiActionValue | undefined; onValue: ((value: A2uiActionValue) => void) | undefined };
}) {
  const draftReply = useDraftReply();
  const theme = usePageTheme();
  const scheme: "light" | "dark" = useColorScheme() === "dark" ? "dark" : "light";
  const firstScheme = useRef(scheme);
  firstScheme.current = scheme;
  const themeCss = inline ? `${theme}@layer ownbot-base{:root{background:transparent}}` : theme;
  const remoteFiles = useBotRecords().data?.find(({ id }) => id === botId)?.remoteFilesInPages === true;
  const view = useRef<WebView<object>>(null);
  const media = usePageMedia(mediaIds, visible);
  const [height, setHeight] = useState<number>();
  const [failedToken, setFailedToken] = useState<string>();
  const lastReply = useRef(0);
  const firstTheme = useRef(themeCss);
  firstTheme.current = themeCss;
  const withCustom = !!custom;
  const documentRevision = withCustom ? undefined : revision;
  const ready = visible && html !== undefined && (!mediaIds?.length || !!media);
  const page = useMemo(() => {
    if (!ready) return undefined;
    const keys = { token: uuid.v4(), media: uuid.v4(), bridge: uuid.v4() };
    return { token: keys.token, source: { html: pageShell({ html, remoteFiles, scheme: firstScheme.current, themeCss: firstTheme.current, media, withCustom, keys }), baseUrl: "about:blank" } };
  }, [html, inline, media, ready, remoteFiles, documentRevision, withCustom]);

  useEffect(() => setHeight(undefined), [page?.token]);
  useEffect(() => { view.current?.injectJavaScript(tellPage({ type: "theme", css: themeCss })); }, [themeCss]);
  const state = custom && JSON.stringify({ data: custom.data, value: custom.value, editable: !!custom.onValue });
  const sendState = () => { if (state) view.current?.injectJavaScript(tellPage(state)); };
  useEffect(sendState, [state]);

  function receive({ nativeEvent }: WebViewMessageEvent) {
    const message = page && readShellMessage(nativeEvent.data, page.token);
    if (!message) return;
    if (message.type === "height") setHeight(message.height);
    else if (message.type === "link") askToOpenPageLink(message.url);
    else if (message.type === "value") {
      const value = readCustomPageValue(message.json);
      if (value !== undefined) custom?.onValue?.(value);
    } else if (Date.now() - lastReply.current >= HTML_PAGE_REPLY_INTERVAL_MS && draftReply(message.text)) {
      // The text only fills the message box. The person still sends it.
      lastReply.current = Date.now();
      onReply?.();
    }
  }

  if (page && failedToken === page.token) return <VisualFallback title={title} summary={fallback} />;
  return <View className={large ? "flex-1" : undefined}>
    <View className={large ? "flex-1" : "overflow-hidden"} style={large || unavailable ? undefined : { height: height ?? initialHeight ?? htmlVisualHeight }}>
      {page ? <WebView<object> ref={view} key={page.token} source={page.source} accessibilityLabel={title} testID="html-page"
        accessibilityHint={inline ? fallback : undefined}
        onMessage={receive} onLoadEnd={sendState} onError={() => setFailedToken(page.token)} originWhitelist={["*"]}
        // Android's WebView bridge reports subframe requests as top-frame requests. The iframe sandbox keeps the shell separate.
        onShouldStartLoadWithRequest={(request) => onlyTheShell(request) ||
          (remoteFiles && request.url.startsWith("https://") && (Platform.OS === "android" || !request.isTopFrame))}
        onOpenWindow={({ nativeEvent }) => {
          if (RichUiLinkUrlSchema.safeParse(nativeEvent.targetUrl).success) askToOpenPageLink(nativeEvent.targetUrl);
        }}
        javaScriptEnabled domStorageEnabled={false} cacheEnabled={false} incognito thirdPartyCookiesEnabled={false} sharedCookiesEnabled={false}
        allowFileAccess={false} allowFileAccessFromFileURLs={false} allowUniversalAccessFromFileURLs={false} geolocationEnabled={false}
        setSupportMultipleWindows javaScriptCanOpenWindowsAutomatically={false} mixedContentMode="never" webviewDebuggingEnabled={false}
        allowsLinkPreview={false} nestedScrollEnabled overScrollMode="never" style={{ backgroundColor: "transparent" }} />
        : <Text className="text-muted-foreground">{fallback}</Text>}
    </View>
  </View>;
}

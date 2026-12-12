import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { A2uiActionValue } from "@ownbot/contracts";
import { useBotList } from "../../lib/bots/queries";
import { useChatBotId } from "../../lib/chat/chat-bot";
import { usePageMedia } from "../../lib/chat/use-page-media";
import { HTML_PAGE_SANDBOX, htmlPageDocument, readCustomPageValue, readHtmlPageMessage } from "./html-page-document";

const tokens = ["background", "foreground", "card", "card-foreground", "muted", "muted-foreground", "border",
  "primary", "primary-foreground", "accent", "accent-foreground", "ring", "radius", "chart-1", "chart-2", "chart-3", "chart-4", "chart-5"];

function themeCss() {
  const root = document.documentElement;
  const style = getComputedStyle(root);
  const colors = tokens.map((key) => `--${key}:${style.getPropertyValue(`--${key}`)};`).join("");
  return `:root{color-scheme:${root.classList.contains("dark") ? "dark" : "light"};${colors}background:var(--background);color:var(--foreground);font-family:system-ui,sans-serif}`;
}

function frameKey() {
  const random = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(random, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

type CustomFrame = {
  data: unknown;
  value: A2uiActionValue | undefined;
  onValue: ((value: A2uiActionValue) => void) | undefined;
};

export function HtmlFrame({ title, initialHeight, html, visible, fallback, mediaIds, unavailable, large, onReady, custom }: {
  title: string; initialHeight?: number | undefined; html: string | undefined; visible: boolean; fallback: string;
  mediaIds?: string[] | undefined; unavailable?: boolean; large?: boolean; onReady?: (() => void) | undefined;
  custom?: CustomFrame;
}) {
  const botId = useChatBotId();
  const remoteFilesSetting = useBotList().data?.find(({ id }) => id === botId)?.remoteFilesInPages;
  const frame = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState<number>();
  const [theme, setTheme] = useState(themeCss);
  const [link, setLink] = useState<string>();
  const [channel, setChannel] = useState<{ key: string; port: MessagePort }>();
  const media = usePageMedia(mediaIds, visible);
  const withBridge = custom !== undefined;
  const page = useMemo(() => {
    if (!visible || !html || (mediaIds?.length && !media)) return;
    const key = media && frameKey();
    const bridgeKey = withBridge ? frameKey() : undefined;
    return {
      html: htmlPageDocument(html, remoteFilesSetting === true, theme, key, bridgeKey),
      ...(key && media ? { media: { key, files: media } } : {}),
      ...(bridgeKey ? { bridgeKey } : {}),
    };
  }, [html, remoteFilesSetting, theme, visible, mediaIds, media, withBridge]);

  useEffect(() => {
    if (!visible || remoteFilesSetting === false) setLink(undefined);
  }, [visible, remoteFilesSetting]);

  useEffect(() => {
    const observer = new MutationObserver(() => setTheme(themeCss()));
    observer.observe(document.documentElement, { attributeFilter: ["class"] });
    return () => observer.disconnect();
  }, []);

  const bridgeKey = page?.bridgeKey;
  useEffect(() => {
    if (unavailable) onReady?.();
    const onMessage = (event: MessageEvent) => {
      const source = frame.current?.contentWindow;
      if (!source || event.source !== source || event.origin !== "null") return;
      const message = readHtmlPageMessage(event, source);
      if (message?.type === "height") setHeight(message.height);
      if (message?.type === "link") setLink(message.url);
      if (event.data?.type === "ready") onReady?.();
      if (bridgeKey && event.data?.type === "custom-port" && event.data.key === bridgeKey &&
        Object.keys(event.data).length === 2 && event.ports.length === 1) {
        setChannel({ key: bridgeKey, port: event.ports[0]! });
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [bridgeKey, onReady, unavailable]);

  const port = channel && channel.key === bridgeKey ? channel.port : undefined;
  const editable = custom?.onValue !== undefined;
  const onValue = useRef(custom?.onValue);
  onValue.current = custom?.onValue;
  useEffect(() => () => port?.close(), [port]);
  useEffect(() => {
    if (!port) return;
    // A block can send values faster than the chat can draw. Keep the last one of each frame.
    let latest: unknown;
    let pending = 0;
    port.onmessage = ({ data }) => {
      latest = data;
      pending ||= requestAnimationFrame(() => {
        pending = 0;
        const value = readCustomPageValue(latest);
        if (value !== undefined) onValue.current?.(value);
      });
    };
    return () => { port.onmessage = null; cancelAnimationFrame(pending); };
  }, [port]);
  const stateJson = custom && JSON.stringify({ data: custom.data, value: custom.value, editable });
  useEffect(() => {
    if (port && stateJson) port.postMessage(stateJson);
  }, [port, stateJson]);

  const showPage = useCallback(() => {
    if (page) frame.current?.contentWindow?.postMessage(page, "*");
  }, [page]);
  useEffect(showPage, [showPage]);

  return <>
    {link && <div className="flex flex-wrap items-center gap-3 py-2 pr-10 text-sm">
      <a href={link} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer" className="break-all underline"
        onClick={() => setLink(undefined)}>Open {new URL(link).hostname}</a>
      <button type="button" className="underline" onClick={() => setLink(undefined)}>Dismiss link</button>
    </div>}
    <div className={large ? "min-h-0 w-full flex-1" : "w-full"} style={large || unavailable ? undefined : { height: height ?? initialHeight ?? 320 }}>
      {page ? <iframe ref={frame} title={title} sandbox={HTML_PAGE_SANDBOX} onLoad={showPage}
        referrerPolicy="no-referrer" {...{ credentialless: "" }} src="/html-page-viewer.html" className="block size-full border-0" />
        : <p className="whitespace-pre-wrap break-words text-sm">{fallback}</p>}
    </div>
  </>;
}

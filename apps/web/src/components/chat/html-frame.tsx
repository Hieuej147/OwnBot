import { useCallback, useContext, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { HTML_PAGE_REPLY_MAX_CHARS, HtmlPageMessageSchema, type A2uiActionValue, type HtmlPagePreview } from "@ownbot/contracts";
import { useBotList } from "../../lib/bots/queries";
import { useChatBotId } from "../../lib/chat/chat-bot";
import { usePageMedia } from "../../lib/chat/use-page-media";
import { htmlVisualHeight, HTML_PAGE_REPLY_INTERVAL_MS, HTML_PAGE_SANDBOX, htmlPageDocument, htmlPagePreviewDocument, readCustomPageValue } from "@ownbot/client-core";
import { readHtmlPageMessage } from "./html-page-document";
import { PageReplyContext } from "./page-reply";

const tokens = ["background", "foreground", "card", "card-foreground", "muted", "muted-foreground", "border",
  "primary", "primary-foreground", "accent", "accent-foreground", "ring", "radius", "chart-1", "chart-2", "chart-3", "chart-4", "chart-5"];

const appScheme = () => document.documentElement.classList.contains("dark") ? "dark" : "light";

// A browser paints an opaque backdrop behind a frame whose document uses another color scheme than the frame element,
// so the element, the viewer and the bot's page all take the app's scheme. The important layered value outranks page CSS.
function themeCss(inline = false) {
  const style = getComputedStyle(document.documentElement);
  const colors = tokens.map((key) => `--${key}:${style.getPropertyValue(`--${key}`)};`).join("");
  return `@layer ownbot-base{:root{color-scheme:${appScheme()} !important;${colors}${inline ? "background:transparent;" : ""}}}`;
}

function frameKey() {
  const random = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(random, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

const DEFAULT_PAGE_HEIGHT = htmlVisualHeight;
export const HTML_PREVIEW_HEIGHT = DEFAULT_PAGE_HEIGHT;

function useRemoteFilesInPages() {
  const botId = useChatBotId();
  return useBotList().data?.find(({ id }) => id === botId)?.remoteFilesInPages === true;
}

export function HtmlPreviewFrame({ title, summary, html }: HtmlPagePreview) {
  const remoteFiles = useRemoteFilesInPages();
  return <StaticHtmlPreviewFrame title={title} summary={summary} html={html} remoteFiles={remoteFiles} />;
}

export function StaticHtmlPreviewFrame({ title, summary, html, remoteFiles = false }: HtmlPagePreview & { remoteFiles?: boolean }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [scheme] = useState(appScheme);
  const srcDoc = useMemo(() => htmlPagePreviewDocument(html, remoteFiles, themeCss(true)), [html, remoteFiles]);
  const showPage = useCallback(() => {
    frame.current?.contentWindow?.postMessage({ html: srcDoc, preview: true }, "*");
  }, [srcDoc]);
  useEffect(showPage, [showPage]);

  // The script-free preview occupies a fixed height until the final frame can measure its content.
  return <figure>
    <div className="w-full" style={{ height: HTML_PREVIEW_HEIGHT }}>
      <iframe ref={frame} title={title ?? summary ?? "Page preview"} sandbox={HTML_PAGE_SANDBOX} onLoad={showPage}
        inert tabIndex={-1} referrerPolicy="no-referrer" {...{ credentialless: "" }} src={`/html-page-viewer.html#${scheme}`}
        className="pointer-events-none block size-full border-0" style={{ backgroundColor: "transparent", colorScheme: scheme }} />
    </div>
    <HtmlPageCaption title={title} />
  </figure>;
}

export function HtmlPageCaption({ title }: { title: string | undefined }) {
  return title ? <figcaption className="mt-1 truncate text-xs text-muted-foreground" title={title}>{title}</figcaption> : null;
}

type CustomFrame = {
  data: unknown;
  value: A2uiActionValue | undefined;
  onValue: ((value: A2uiActionValue) => void) | undefined;
};

export function HtmlFrame({ title, initialHeight, previewHeight, html, revision, visible, fallback, mediaIds, unavailable, inline, describedBy,
  large, onReady, custom, onReplySuggested }: {
  title: string; initialHeight?: number | undefined; html: string | undefined; visible: boolean; fallback: string;
  mediaIds?: string[] | undefined; unavailable?: boolean; large?: boolean; onReady?: (() => void) | undefined;
  previewHeight?: number | undefined; inline?: boolean; describedBy?: string;
  revision?: number; custom?: CustomFrame; onReplySuggested?: () => void;
}) {
  const remoteFiles = useRemoteFilesInPages();
  const frame = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState<number>();
  const [scheme] = useState(appScheme);
  const [link, setLink] = useState<string>();
  // The bar shows above the page, which a tall page may have scrolled out of view.
  const linkBar = useRef<HTMLDivElement>(null);
  useEffect(() => { if (link) linkBar.current?.scrollIntoView({ block: "nearest" }); }, [link]);
  const [channel, setChannel] = useState<{ key: string; port: MessagePort }>();
  const media = usePageMedia(mediaIds, visible);
  const pageReply = useContext(PageReplyContext);
  const withCustom = custom !== undefined;
  const page = useMemo(() => {
    if (!visible || !html || (mediaIds?.length && !media)) return;
    const key = media && frameKey();
    const bridgeKey = frameKey();
    return {
      html: htmlPageDocument(html, remoteFiles, themeCss(inline), key, bridgeKey, withCustom),
      ...(key && media ? { media: { key, files: media } } : {}),
      bridgeKey,
    };
  }, [html, revision, remoteFiles, visible, mediaIds, media, withCustom, inline]);

  useEffect(() => setLink(undefined), [page]);
  // An unloaded page keeps its measured height, so the chat around it does not move.
  useEffect(() => setHeight(undefined), [revision]);

  const ready = useEffectEvent(() => onReady?.());
  useEffect(() => { if (unavailable) ready(); }, [unavailable]);

  const bridgeKey = page?.bridgeKey;
  useLayoutEffect(() => {
    if (!bridgeKey) return;
    let connected = false;
    const onMessage = (event: MessageEvent) => {
      const source = frame.current?.contentWindow;
      if (!source || event.source !== source || event.origin !== "null") return;
      const message = readHtmlPageMessage(event, source);
      if (message?.type === "height") setHeight(message.height);
      if (message?.type === "link") setLink(message.url);
      if (event.data?.type === "ready") ready();
      if (!connected && event.data?.type === "custom-port" && event.data.key === bridgeKey &&
        Object.keys(event.data).length === 2 && event.ports.length === 1) {
        connected = true;
        setChannel({ key: bridgeKey, port: event.ports[0]! });
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [bridgeKey]);

  const port = channel && channel.key === bridgeKey ? channel.port : undefined;
  const editable = custom?.onValue !== undefined;
  const lastReply = useRef(-Infinity);
  const handleValue = useEffectEvent((value: A2uiActionValue) => custom?.onValue?.(value));
  const handleReply = useEffectEvent((text: string) => pageReply?.current?.(text, onReplySuggested));
  useLayoutEffect(() => {
    if (!port) return;
    const updateTheme = () => port.postMessage({ type: "theme", css: themeCss(inline) });
    const observer = new MutationObserver(updateTheme);
    observer.observe(document.documentElement, { attributeFilter: ["class"] });
    updateTheme();
    let latestValue: string | undefined;
    let latestReply: object | undefined;
    let pending = 0;
    port.onmessage = ({ data }) => {
      if (typeof data === "string") latestValue = data;
      else if (data?.type === "suggest-reply" && typeof data.text === "string" && data.text.length <= HTML_PAGE_REPLY_MAX_CHARS) latestReply = data;
      else return;
      pending ||= requestAnimationFrame(() => {
        pending = 0;
        const value = readCustomPageValue(latestValue);
        latestValue = undefined;
        if (value !== undefined) handleValue(value);
        const time = performance.now();
        if (latestReply !== undefined && time - lastReply.current >= HTML_PAGE_REPLY_INTERVAL_MS) {
          const reply = HtmlPageMessageSchema.safeParse(latestReply);
          if (reply.success && reply.data.type === "suggest-reply") {
            lastReply.current = time;
            handleReply(reply.data.text);
          }
        }
        latestReply = undefined;
      });
    };
    return () => {
      observer.disconnect();
      port.onmessage = null;
      port.close();
      cancelAnimationFrame(pending);
    };
  }, [port, inline]);
  const stateJson = custom && JSON.stringify({ data: custom.data, value: custom.value, editable });
  useEffect(() => {
    if (port && stateJson) port.postMessage(stateJson);
  }, [port, stateJson]);

  const showPage = useCallback(() => {
    if (page) frame.current?.contentWindow?.postMessage(page, "*");
  }, [page]);
  useEffect(showPage, [showPage]);

  return <>
    {link && <div ref={linkBar} className="flex flex-wrap items-center gap-3 py-2 pr-10 text-sm">
      <a href={link} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer" className="break-all underline"
        onClick={() => setLink(undefined)}>Open {new URL(link).hostname}</a>
      <button type="button" className="underline" onClick={() => setLink(undefined)}>Dismiss link</button>
    </div>}
    <div className={large ? "min-h-0 w-full flex-1" : "w-full"}
      style={large || unavailable ? undefined : { height: height ?? previewHeight ?? initialHeight ?? DEFAULT_PAGE_HEIGHT }}>
      {page ? <iframe ref={frame} title={title} aria-describedby={describedBy} sandbox={HTML_PAGE_SANDBOX} onLoad={showPage}
        referrerPolicy="no-referrer" {...{ credentialless: "" }} src={`/html-page-viewer.html#${scheme}`} className="block size-full border-0"
        style={inline ? { backgroundColor: "transparent", colorScheme: scheme } : { colorScheme: scheme }} />
        : <p className="whitespace-pre-wrap break-words text-sm">{fallback}</p>}
    </div>
  </>;
}

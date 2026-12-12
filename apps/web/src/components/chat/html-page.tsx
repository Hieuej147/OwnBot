import { IconMaximize, IconMinimize } from "@tabler/icons-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { HtmlPageSurface } from "@ownbot/contracts";
import { useBotList } from "../../lib/bots/queries";
import { useChatBotId } from "../../lib/chat/chat-bot";
import { useNearViewport } from "../../lib/chat/use-near-viewport";
import { usePageMedia } from "../../lib/chat/use-page-media";
import { useRecentPage } from "../../lib/chat/use-recent-page";
import { useChatSurface } from "../../lib/threads/queries";
import { HTML_PAGE_SANDBOX, htmlPageDocument, readHtmlPageMessage } from "./html-page-document";

const tokens = ["background", "foreground", "card", "card-foreground", "muted", "muted-foreground", "border",
  "primary", "primary-foreground", "accent", "accent-foreground", "ring", "radius", "chart-1", "chart-2", "chart-3", "chart-4", "chart-5"];

function themeCss() {
  const root = document.documentElement;
  const style = getComputedStyle(root);
  const colors = tokens.map((key) => `--${key}:${style.getPropertyValue(`--${key}`)};`).join("");
  return `:root{color-scheme:${root.classList.contains("dark") ? "dark" : "light"};${colors}background:var(--background);color:var(--foreground);font-family:system-ui,sans-serif}`;
}

export default function HtmlPage({ surface, threadId, onReady }: {
  surface: HtmlPageSurface; threadId: string; onReady?: (() => void) | undefined;
}) {
  const { htmlPage, surfaceId, botName, summary } = surface;
  const botId = useChatBotId();
  const remoteFilesSetting = useBotList().data?.find(({ id }) => id === botId)?.remoteFilesInPages;
  const section = useRef<HTMLElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const near = useNearViewport(section);
  const [height, setHeight] = useState(htmlPage.height ?? 320);
  const [theme, setTheme] = useState(themeCss);
  const [link, setLink] = useState<string>();
  const [fullscreen, setFullscreen] = useState(false);
  const [expanded, setExpanded] = useState(false);

  const recent = useRecentPage(surfaceId, near);
  const visible = near || recent || fullscreen || expanded;
  const { data, isError: unavailable } = useChatSurface(threadId, surfaceId, visible);
  const html = data && "html" in data ? data.html : undefined;
  const mediaIds = data && "mediaArtifactIds" in data ? data.mediaArtifactIds : undefined;
  const media = usePageMedia(mediaIds, visible);
  useEffect(() => {
    if (!visible || remoteFilesSetting === false) setLink(undefined);
  }, [visible, remoteFilesSetting]);

  useEffect(() => {
    const themeObserver = new MutationObserver(() => setTheme(themeCss()));
    themeObserver.observe(document.documentElement, { attributeFilter: ["class"] });
    const onMessage = (event: MessageEvent) => {
      const message = readHtmlPageMessage(event, frame.current?.contentWindow ?? null);
      if (message?.type === "height") setHeight(message.height);
      if (message?.type === "link") setLink(message.url);
    };
    const onFullscreen = () => setFullscreen(document.fullscreenElement === section.current);
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") setExpanded(false); };
    window.addEventListener("message", onMessage);
    document.addEventListener("fullscreenchange", onFullscreen);
    document.addEventListener("keydown", onKey);
    return () => {
      themeObserver.disconnect();
      window.removeEventListener("message", onMessage);
      document.removeEventListener("fullscreenchange", onFullscreen);
      document.removeEventListener("keydown", onKey);
    };
  }, []);

  const page = useMemo(() => {
    if (!visible || !html || (mediaIds?.length && !media)) return;
    const key = media && Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
    const srcDoc = htmlPageDocument(html, remoteFilesSetting === true, theme, key);
    return media ? { html: srcDoc, media: { key, files: media } } : { html: srcDoc };
  }, [html, remoteFilesSetting, theme, visible, mediaIds, media]);
  const showPage = useCallback(() => {
    if (page) frame.current?.contentWindow?.postMessage(page, "*");
  }, [page]);
  useEffect(showPage, [showPage]);
  useEffect(() => {
    if (unavailable) onReady?.();
    const ready = (event: MessageEvent) => {
      if (event.source === frame.current?.contentWindow && event.origin === "null" && event.data?.type === "ready") onReady?.();
    };
    window.addEventListener("message", ready);
    return () => window.removeEventListener("message", ready);
  }, [onReady, unavailable]);
  const toggleFullscreen = async () => {
    if (expanded) setExpanded(false);
    else if (fullscreen) await document.exitFullscreen();
    else if (section.current?.requestFullscreen) {
      try { await section.current.requestFullscreen(); }
      catch { setExpanded(true); }
    } else setExpanded(true);
  };

  const large = fullscreen || expanded;
  return <section ref={section} aria-label={`Page made by ${botName}`} className={expanded
    ? "group fixed inset-0 z-50 flex flex-col bg-background text-foreground"
    : "group relative my-2 flex w-full min-w-0 flex-col bg-background text-foreground"}>
    <button type="button" aria-label={large ? "Exit full screen" : "Full screen"} title={large ? "Exit full screen" : "Full screen"}
      className={`absolute top-2 right-2 z-10 rounded-md bg-background/80 p-1.5 text-muted-foreground transition-opacity hover:text-foreground focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-ring pointer-coarse:opacity-100 ${large ? "" : "opacity-0 group-hover:opacity-100"}`}
      onClick={() => void toggleFullscreen()}>{large ? <IconMinimize aria-hidden="true" className="size-4" /> : <IconMaximize aria-hidden="true" className="size-4" />}</button>
    {link && <div className="flex flex-wrap items-center gap-3 py-2 pr-10 text-sm">
      <a href={link} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer" className="break-all underline"
        onClick={() => setLink(undefined)}>Open {new URL(link).hostname}</a>
      <button type="button" className="underline" onClick={() => setLink(undefined)}>Dismiss link</button>
    </div>}
    <div className={large ? "min-h-0 w-full flex-1" : "w-full"}
      style={large || unavailable ? undefined : { height }}>
      {page ? <iframe ref={frame} title={htmlPage.title} sandbox={HTML_PAGE_SANDBOX} onLoad={showPage}
        referrerPolicy="no-referrer" {...{ credentialless: "" }} src="/html-page-viewer.html" className="block size-full border-0" />
        : <p className="whitespace-pre-wrap break-words text-sm">{summary}</p>}
    </div>
  </section>;
}

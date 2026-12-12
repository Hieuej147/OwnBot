import { IconMaximize, IconMinimize } from "@tabler/icons-react";
import { useEffect, useRef, useState } from "react";
import type { HtmlPageSurface } from "@ownbot/contracts";
import { useNearViewport } from "../../lib/chat/use-near-viewport";
import { useRecentPage } from "../../lib/chat/use-recent-page";
import { useChatSurface } from "../../lib/threads/queries";
import { HtmlFrame } from "./html-frame";

export default function HtmlPage({ surface, threadId, onReady }: {
  surface: HtmlPageSurface; threadId: string; onReady?: (() => void) | undefined;
}) {
  const { surfaceId, botName } = surface;
  const section = useRef<HTMLElement>(null);
  const near = useNearViewport(section);
  const [fullscreen, setFullscreen] = useState(false);
  const [expanded, setExpanded] = useState(false);

  const recent = useRecentPage(surfaceId, near);
  const visible = near || recent || fullscreen || expanded;
  const { data, isError: unavailable, refetch } = useChatSurface(threadId, surfaceId, visible);
  const body = data && "html" in data ? data : undefined;
  const { htmlPage, summary, revision } = body ?? surface;
  const stale = body !== undefined && body.revision < surface.revision;

  useEffect(() => {
    if (visible && stale) void refetch({ cancelRefetch: false });
  }, [visible, stale, refetch, surface.revision]);

  useEffect(() => {
    const onFullscreen = () => setFullscreen(document.fullscreenElement === section.current);
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") setExpanded(false); };
    document.addEventListener("fullscreenchange", onFullscreen);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("fullscreenchange", onFullscreen);
      document.removeEventListener("keydown", onKey);
    };
  }, []);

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
    <HtmlFrame title={htmlPage.title} initialHeight={htmlPage.height} html={body?.html} revision={revision} visible={visible} fallback={summary}
      mediaIds={body?.mediaArtifactIds} unavailable={unavailable} large={large} onReady={onReady} onReplySuggested={() => {
        if (fullscreen) void document.exitFullscreen().catch(() => {});
        if (expanded) setExpanded(false);
      }} />
  </section>;
}

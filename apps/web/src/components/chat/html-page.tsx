import { IconCopy, IconDots, IconDownload, IconMaximize, IconMinimize } from "@tabler/icons-react";
import { useEffect, useId, useRef, useState } from "react";
import type { HtmlPageSurface } from "@ownbot/contracts";
import { artifactContentUrl } from "../../lib/chat/artifacts";
import { useNearViewport } from "../../lib/chat/use-near-viewport";
import { useRecentPage } from "../../lib/chat/use-recent-page";
import { useChatSurface } from "../../lib/threads/queries";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { HtmlFrame, HtmlPageCaption } from "./html-frame";

const toolbarButton = "grid size-8 place-items-center rounded-md bg-background/90 text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring";

export default function HtmlPage({ surface, threadId, onReady, previewHeight }: {
  surface: HtmlPageSurface; threadId: string; onReady?: (() => void) | undefined; previewHeight?: number | undefined;
}) {
  const { surfaceId, botName } = surface;
  const section = useRef<HTMLElement>(null);
  const entryRevision = useRef(surface.revision);
  const summaryId = useId();
  const near = useNearViewport(section);
  const [fullscreen, setFullscreen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [copyStatus, setCopyStatus] = useState("");

  const recent = useRecentPage(surfaceId, near);
  const visible = near || recent || fullscreen || expanded;
  const { data, isError, refetch } = useChatSurface(threadId, surfaceId, visible);
  const body = data && "html" in data ? data : undefined;
  const unavailable = isError && !body;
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

  const copySummary = async () => {
    try {
      await navigator.clipboard.writeText(summary);
      setCopyStatus("Summary copied.");
    } catch {
      setCopyStatus("Could not copy the summary.");
    }
  };

  const large = fullscreen || expanded;
  const fullscreenLabel = large ? "Exit full screen" : "Full screen";
  return <section ref={section} aria-label={`Page made by ${botName}`} className={expanded
    ? "fixed inset-0 z-50 flex flex-col bg-background text-foreground"
    : `group/page relative flex w-full min-w-0 flex-col ${fullscreen ? "bg-background text-foreground" : ""} ${unavailable ? "rounded-md border border-border p-3" : ""}`}>
    <div role="group" aria-label="Page controls"
      className={`absolute top-2 right-2 z-10 flex gap-1 transition-opacity ${large || menuOpen
        ? "" : "opacity-0 group-hover/page:opacity-100 group-focus-within/page:opacity-100 pointer-coarse:opacity-100"}`}>
      <button type="button" aria-label={fullscreenLabel} title={fullscreenLabel}
        className={`${toolbarButton} ${large ? "" : "pointer-coarse:hidden"}`} onClick={() => void toggleFullscreen()}>
        {large ? <IconMinimize aria-hidden="true" className="size-4" /> : <IconMaximize aria-hidden="true" className="size-4" />}
      </button>
      {!large && <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen} modal={false}>
        <DropdownMenuTrigger aria-label="Page options" title="Page options" className={`${toolbarButton} pointer-coarse:size-11`}>
          <IconDots aria-hidden="true" className="size-4" />
        </DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem onClick={() => void toggleFullscreen()}><IconMaximize />Full screen</DropdownMenuItem>
          <DropdownMenuItem onClick={() => void copySummary()}><IconCopy />Copy summary</DropdownMenuItem>
          {body && <DropdownMenuItem render={<a href={artifactContentUrl(htmlPage.artifactId ?? surfaceId)} download />}>
            <IconDownload />Download HTML
          </DropdownMenuItem>}
        </DropdownMenuContent>
      </DropdownMenu>}
    </div>
    <p id={summaryId} className="sr-only">{summary}</p>
    <p role="status" className="sr-only">{copyStatus}</p>
    {unavailable && <p role="alert" className="pr-20 text-sm font-medium">Could not show this visual</p>}
    <figure className={large ? "flex min-h-0 flex-1 flex-col" : undefined}>
      <HtmlFrame title={htmlPage.title ?? "HTML page"} initialHeight={htmlPage.height} previewHeight={revision === entryRevision.current ? previewHeight : undefined}
        html={body?.html} revision={revision} visible={visible} fallback={summary} mediaIds={body?.mediaArtifactIds}
        unavailable={unavailable} inline describedBy={summaryId} large={large} onReady={onReady} onReplySuggested={() => {
          if (fullscreen) void document.exitFullscreen().catch(() => {});
          if (expanded) setExpanded(false);
        }} />
      <HtmlPageCaption title={htmlPage.title} />
    </figure>
  </section>;
}

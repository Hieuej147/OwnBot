import { IconLoader2 } from "@tabler/icons-react";
import { lazy, Suspense, useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { queryKeys } from "@ownbot/client-core";
import {
  HTML_RENDER_TOOL, RichUiPreviewSchema, RichUiSurfaceHeaderSchema, RichUiSurfaceSchema,
  type A2uiActionRequest, type A2uiPreviewSurface, type A2uiSurface, type A2uiSurfaceHeader, type HtmlPagePreview, type HtmlPageSurface, type RichUiPreview,
} from "@ownbot/contracts";
import { submitThreadSurfaceAction } from "../../lib/chat/surface-actions";
import { getActiveRun, subscribeActiveRuns } from "../../lib/chat/active-run";
import { useNearViewport } from "../../lib/chat/use-near-viewport";
import { EarlierChatHistoryContext, useChatSurface } from "../../lib/threads/queries";
import { Skeleton } from "../ui/skeleton";
import { HTML_PREVIEW_HEIGHT, HtmlPreviewFrame } from "./html-frame";

const SurfaceContent = lazy(() => import("./a2ui-content"));
const HtmlPage = lazy(() => import("./html-page"));
const visualClass = "my-2 w-full min-w-0 max-w-2xl";

export function A2uiSurfacePart({ data, threadId }: { data: unknown; threadId?: string | undefined }) {
  const activeRun = useSyncExternalStore(subscribeActiveRuns, () => threadId ? getActiveRun(threadId) : undefined);
  const transient = RichUiPreviewSchema.safeParse(data);
  if (transient.success) {
    if (transient.data.status === "removed" || (threadId !== undefined && activeRun !== transient.data.runId)) return null;
    return <SurfaceSlot key={transient.data.surfaceId} preview={transient.data} threadId={threadId} />;
  }
  const live = RichUiSurfaceSchema.safeParse(data);
  const parsed = live.success ? live : RichUiSurfaceHeaderSchema.safeParse(data);
  if (!parsed.success) return null;
  return <SurfaceSlot key={parsed.data.surfaceId} surface={parsed.data} threadId={threadId} running={activeRun !== undefined} />;
}

type Preview = Exclude<RichUiPreview, { status: "removed" }>;

function SurfaceSlot({ surface, preview, threadId, running = false }: {
  surface?: A2uiSurfaceHeader | A2uiSurface | HtmlPageSurface;
  preview?: Preview;
  threadId: string | undefined;
  running?: boolean;
}) {
  // Adapted from CopilotKit A2UIMessageRenderer (MIT, Copyright Atai Barkai).
  // Carry the last status into Suspense while the final renderer loads.
  const lastStatus = useRef<Preview | undefined>(undefined);
  if (preview) lastStatus.current = preview;
  const status = lastStatus.current;
  const loading = status ? <PreviewStatus preview={status} /> : undefined;
  if ((surface && "htmlPage" in surface) || preview?.tool === HTML_RENDER_TOOL) {
    const page = status?.status === "building" ? status.page : undefined;
    return <HtmlPageSlot surface={surface && "htmlPage" in surface ? surface : undefined} threadId={threadId}
      preview={page} loading={status?.status === "failed"
        ? <div className="rounded-md border border-border px-3">{loading}</div> : loading} />;
  }
  if (surface?.closed) return <Visual surface={surface} body={undefined} loading={undefined} />;
  const live = surface && "a2ui_operations" in surface ? surface : undefined;
  const partial = preview?.status === "building" ? preview.surface : undefined;
  const props = { surface, live, partial, loading };
  return threadId
    ? <StoredVisual {...props} threadId={threadId} surfaceId={(surface ?? preview)!.surfaceId} running={running} />
    : <Visual {...props} body={live ?? partial} />;
}

function PreviewStatus({ preview }: { preview: Preview }) {
  const noun = preview.tool === HTML_RENDER_TOOL ? "page" : "visual";
  const tokens = preview.status === "building" ? preview.progressTokens : 0;
  const drawing = preview.status === "building" && preview.surface !== undefined;
  return <div className="py-2 text-sm text-muted-foreground">
    {preview.status !== "failed" && !drawing && <Sketch tokens={tokens} />}
    <p className="flex items-center gap-2">
      {preview.status !== "failed" && <IconLoader2 aria-hidden="true" className="size-4 shrink-0 animate-spin" />}
      <span role="status">{preview.status === "building" ? `Building ${noun}…`
        : preview.status === "retrying" ? `Retrying ${noun}…` : `Could not build ${noun}.`}</span>
      {tokens > 0 && <span aria-hidden="true" className="tabular-nums">about {tokens} tokens</span>}
    </p>
  </div>;
}

const sketchRows = [["w-1/4", "w-1/2"], ["w-2/5", "w-1/5"], ["w-1/3", "w-1/4", "w-1/5"], ["w-1/2", "w-1/4"]];

/** A wireframe that gains rows as tokens arrive, adapted from CopilotKit A2UIGeneratingSkeleton (MIT, Copyright Atai Barkai). */
function Sketch({ tokens }: { tokens: number }) {
  const rows = tokens < 50 ? 1 : tokens < 200 ? 2 : tokens < 400 ? 3 : 4;
  return <div aria-hidden="true" data-slot="visual-sketch" className="mb-3 space-y-2.5">
    {sketchRows.map((widths, row) => <div key={row} className={`flex gap-2 transition-opacity duration-500 ${row < rows ? "opacity-100" : "opacity-25"}`}>
      {widths.map((width, index) => <Skeleton key={index} className={`h-3 ${width}`} style={{ animationDelay: `${(row + index) * 150}ms` }} />)}
    </div>)}
  </div>;
}

/** Keep the preview in the slot until the final iframe is ready. */
function HtmlPageSlot({ surface, threadId, loading, preview }: {
  surface: HtmlPageSurface | undefined; threadId: string | undefined; loading: ReactNode; preview: HtmlPagePreview | undefined;
}) {
  const [ready, setReady] = useState(!loading);
  const onReady = useCallback(() => setReady(true), []);
  const finalSurfaceId = surface?.surfaceId;
  useEffect(() => {
    if (ready || !finalSurfaceId) return;
    const timer = setTimeout(onReady, 8_000);
    return () => clearTimeout(timer);
  }, [onReady, ready, finalSurfaceId]);
  return <div className="html-page-slot relative my-2 w-full min-w-0" data-width={surface?.htmlPage.width ?? preview?.width}>
    {surface && threadId && <div className={ready ? undefined : "pointer-events-none absolute inset-0 opacity-0"} inert={!ready} aria-hidden={!ready}>
      <Suspense fallback={ready ? <SurfaceSummary summary={surface.summary} /> : null}>
        <HtmlPage surface={surface} threadId={threadId} onReady={onReady} previewHeight={preview ? HTML_PREVIEW_HEIGHT : undefined} />
      </Suspense>
    </div>}
    {!ready && (preview ? <HtmlPreviewFrame {...preview} /> : loading)}
  </div>;
}

function StoredVisual({ surface, surfaceId, threadId, live, partial, loading, running }: {
  surface: A2uiSurfaceHeader | undefined; surfaceId: string; threadId: string; live: A2uiSurface | undefined;
  partial: A2uiPreviewSurface | undefined; loading: ReactNode;
  running: boolean;
}) {
  const queryClient = useQueryClient();
  const earlier = useContext(EarlierChatHistoryContext);
  const region = useRef<HTMLElement>(null);
  const near = useNearViewport(region, true);
  const { data, refetch } = useChatSurface(threadId, surfaceId, near && surface !== undefined, live);
  const stale = data !== undefined && data.revision < (surface?.revision ?? 0);
  useEffect(() => {
    if (near && stale && !live) void refetch();
  }, [near, stale, live, refetch, surface?.revision]);
  const cached = surface && data && "a2ui_operations" in data ? data : undefined;
  const body = cached && (!live || cached.revision >= live.revision) ? cached : live ?? partial;
  const submitAction = useCallback(async (action: A2uiActionRequest) => {
    await submitThreadSurfaceAction(threadId, surfaceId, action);
    await queryClient.invalidateQueries({ queryKey: queryKeys.threadMessages(threadId) });
  }, [queryClient, surfaceId, threadId]);
  return <Visual surface={surface} body={body} region={region} loading={loading}
    submitAction={earlier || running || (cached === body && stale) ? undefined : submitAction} />;
}

function SurfaceSummary({ summary }: { summary: string }) {
  return <p className="whitespace-pre-wrap break-words text-sm">{summary}</p>;
}

function Visual({ surface, body, region, loading, submitAction }: {
  surface: A2uiSurfaceHeader | undefined;
  body: A2uiSurface | A2uiPreviewSurface | undefined;
  region?: RefObject<HTMLElement | null>;
  loading: ReactNode;
  submitAction?: ((action: A2uiActionRequest) => Promise<void>) | undefined;
}) {
  const botName = (surface ?? body)?.botName;
  const closed = surface?.closed || (body && "closed" in body && body.closed);
  const summary = body?.summary ?? surface?.summary;
  const fallback = loading ?? (summary && <SurfaceSummary summary={summary} />);
  const drawing = body !== undefined && surface === undefined;
  const width = body?.width ?? surface?.width ?? "normal";
  return <section ref={region} aria-label={botName ? `Visual from ${botName}` : undefined} data-width={width}
    className={width === "normal" ? visualClass : "a2ui-visual my-2 w-full min-w-0"}>
    <div className="min-w-0 space-y-3" data-drawing={drawing || undefined}>
      {closed ? <><p className="text-sm font-medium">Visual closed</p>{summary && <SurfaceSummary summary={summary} />}</>
        : <Suspense fallback={fallback}>
          {body ? <SurfaceContent surface={body} submitAction={submitAction} /> : fallback}
        </Suspense>}
    </div>
    {drawing && loading}
  </section>;
}

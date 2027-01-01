import { queryKeys, visualPlaceholderHeight, visualWidths } from "@ownbot/client-core";
import {
  HTML_RENDER_TOOL, RichUiPreviewSchema, RichUiSurfaceHeaderSchema, RichUiSurfaceSchema,
  a2uiDisplayTitle, readA2uiPreviewInput, readA2uiSurfaceInput, resolveA2uiComposition, type A2uiActionRequest,
} from "@ownbot/contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useAuiState } from "@assistant-ui/react-native";
import { useEffect, useMemo, useRef, type ReactNode } from "react";
import { View } from "react-native";
import { Text } from "../shared/text";
import { foregroundRequest } from "../../lib/api/host";
import type { SurfaceForm } from "../../lib/content/form-state";
import { readSurface, sendSurfaceAction } from "../../lib/content/surface-api";
import { useSession } from "../../lib/session/session";
import { useSessionServices } from "../../lib/session/session-root";
import { CatalogBlock } from "./a2ui-blocks";
import { SurfaceComposition } from "./a2ui-form";
import { A2uiNode } from "./a2ui-nodes";
import { HtmlPage } from "./html-page";
import { HtmlPagePreviewView } from "./html-view";
import { VisualBoundary, VisualFallback } from "./visual-fallback";
import { VisualMediaScope, VisualScope } from "./visual-scope";

export function SurfaceSlot({ data, threadId, near, form }: {
  data: unknown; threadId: string; near: boolean; form: SurfaceForm;
}) {
  const { origin, userId, request, foreground } = useSession();
  const queryClient = useQueryClient();
  const { changes } = useSessionServices();
  const running = useAuiState((state) => state.thread.isRunning);
  const botId = queryClient.getQueryData<{ botId: string }>(["mobile", "chat", threadId])?.botId;
  const parsed = useMemo(() => {
    const preview = RichUiPreviewSchema.safeParse(data).data;
    if (preview) return { preview, header: undefined, live: undefined, id: preview.surfaceId };
    const surface = RichUiSurfaceSchema.safeParse(data).data;
    const header = surface ?? RichUiSurfaceHeaderSchema.safeParse(data).data;
    const live = surface && "a2ui_operations" in surface ? surface : undefined;
    return { preview: undefined, header, live, id: header?.surfaceId };
  }, [data]);
  const { preview, header, live, id } = parsed;
  const stored = !!header && !("htmlPage" in header) && !header.closed && !live;
  const queryKey = useMemo(() => queryKeys.threadSurface(threadId, id ?? ""), [id, threadId]);
  const canLoad = stored && near && !!foreground && !foreground.aborted;
  const query = useQuery({
    queryKey, enabled: canLoad, staleTime: Infinity, retry: false,
    queryFn({ signal }) {
      if (!foreground || !id) throw new Error("Could not load the visual.");
      return readSurface(foregroundRequest(request, foreground), threadId, id, signal);
    },
  });
  useEffect(() => {
    if (live) queryClient.setQueryData<typeof live>(queryKey, (old) => old && old.revision >= live.revision ? old : live);
  }, [live, queryClient, queryKey]);
  const { data: cached, refetch } = query;
  useEffect(() => {
    if (canLoad && cached && header && cached.revision < header.revision) void refetch();
  }, [canLoad, cached, header?.revision, refetch]);
  const committed = cached && "a2ui_operations" in cached && (!live || cached.revision > live.revision) ? cached : live;
  const partial = preview?.status === "building" ? preview.surface : undefined;
  const lastPreview = useRef<typeof partial>(undefined);
  useEffect(() => {
    if (partial) lastPreview.current = partial;
    if (committed || preview?.status === "removed" || preview?.status === "failed") lastPreview.current = undefined;
  }, [committed, partial, preview?.status]);
  const drawing = !committed && (partial ?? (header && lastPreview.current));
  const input = useMemo(() => committed ? readA2uiSurfaceInput(committed) : drawing ? readA2uiPreviewInput(drawing) : null,
    [committed, drawing]);
  const root = useMemo(() => input && "components" in input ? resolveA2uiComposition(input) : null, [input]);
  const anchor = header?.anchorMessageId;
  const webUrl = `${origin}/c/${encodeURIComponent(threadId)}${anchor ? `?message=${encodeURIComponent(anchor)}` : ""}`;
  const closed = (header && "closed" in header && header.closed) || committed?.closed;
  const summary = header?.summary ?? partial?.summary ?? (preview && "summary" in preview ? preview.summary : undefined);
  const title = header && "htmlPage" in header ? header.htmlPage.title
    : (input ? a2uiDisplayTitle(input, root) : undefined) ?? (header && "title" in header ? header.title : undefined)
      ?? partial?.title ?? lastPreview.current?.title ?? (preview && "title" in preview ? preview.title : undefined);
  const width = (header && "htmlPage" in header ? header.htmlPage.width : header?.width) ??
    partial?.width ?? (preview && "width" in preview ? preview.width : undefined) ?? "normal";
  const fallback = <VisualFallback title={title} summary={summary} />;
  const stale = !!header && !!committed && committed.revision < header.revision;
  const editable = !!foreground && !foreground.aborted && !stale && (!running || !!drawing);
  const submit = committed && !closed && editable && id && foreground ? async (action: A2uiActionRequest) => {
    try {
      await sendSurfaceAction(foregroundRequest(request, foreground), threadId, id, action);
      changes.publish({ topic: "thread", id: threadId });
    } catch (error) {
      void queryClient.invalidateQueries({ queryKey });
      changes.publish({ topic: "thread", id: threadId });
      throw error;
    }
  } : undefined;
  if (preview?.status === "removed" || (preview && preview.status !== "failed" && !running && !committed) || !id) return null;
  const page = preview?.status === "building" ? preview.page : undefined;
  const html = preview?.tool === HTML_RENDER_TOOL;
  const noun = preview?.tool === HTML_RENDER_TOOL ? "page" : "visual";
  const status = preview?.status === "building" ? `Building ${noun}…` : preview?.status === "retrying" ? `Retrying ${noun}…`
    : undefined;
  const reserve = status && !page && preview?.status === "building" ? visualPlaceholderHeight(
    preview && "template" in preview ? preview.template : undefined, html) : undefined;
  let body: ReactNode;
  if (header && "htmlPage" in header) {
    body = <HtmlPage surface={header} threadId={threadId} botId={botId} near={near} />;
  } else if (page) {
    body = <HtmlPagePreviewView page={page} botId={botId} near={near} />;
  } else if (closed) {
    body = <>
      <Text className="font-semibold text-muted-foreground">Visual closed</Text>
      {summary && <Text selectable className="text-foreground">{summary}</Text>}
    </>;
  } else if (input && "components" in input && root) {
    body = <SurfaceComposition key={id} input={input} root={root} revision={committed?.revision ?? 1} preview={!committed}
      editable={editable} form={form} submit={submit} storageScope={JSON.stringify([origin, userId, threadId, id])}>
      {(rendered) => <VisualScope value={{ near, botId, revision: committed?.revision ?? 1, primary: input.theme?.primaryColor }}>
        <A2uiNode key={rendered.component.id} node={rendered} webUrl={webUrl} />
      </VisualScope>}
    </SurfaceComposition>;
  } else if (input && "template" in input) {
    body = <CatalogBlock block={input} primary={input.theme?.primaryColor} />;
  } else if (preview?.status === "failed" || committed || query.isError || drawing) {
    body = fallback;
  } else if (summary) {
    body = <Text selectable className="text-foreground">{summary}</Text>;
  }
  return <View testID={`visual-${id}`} className="w-full min-w-0 gap-2 py-2" style={{ maxWidth: visualWidths[width], minHeight: reserve }}>
    {status && !body && <View testID="visual-sketch" accessibilityElementsHidden importantForAccessibility="no-hide-descendants" className="gap-2">
      <View className="h-3 w-1/3 rounded-full bg-muted" />
      <View className="h-3 w-2/3 rounded-full bg-muted" />
      <View className="h-3 w-1/2 rounded-full bg-muted" />
    </View>}
    <VisualBoundary resetKey={committed ?? data} fallback={fallback}>
      <VisualMediaScope value={{ resolutions: committed?.resolvedMedia, preview: !!drawing }}>{body}</VisualMediaScope>
    </VisualBoundary>
    {status && !page && <Text accessibilityLiveRegion="polite" className="text-muted-foreground">{status}</Text>}
  </View>;
}

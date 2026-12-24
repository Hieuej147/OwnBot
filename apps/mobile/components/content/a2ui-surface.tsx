import { queryKeys } from "@ownbot/client-core";
import {
  HTML_RENDER_TOOL, RichUiPreviewSchema, RichUiSurfaceHeaderSchema, RichUiSurfaceSchema,
  readA2uiPreviewInput, readA2uiSurfaceInput, resolveA2uiComposition, type A2uiActionRequest,
} from "@ownbot/contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useAuiState } from "@assistant-ui/react-native";
import { useEffect, useMemo, useRef } from "react";
import { Text, View } from "react-native";
import { foregroundRequest } from "../../lib/api/host";
import type { SurfaceForm } from "../../lib/content/form-state";
import { readSurface, sendSurfaceAction } from "../../lib/content/surface-api";
import { useSession } from "../../lib/session/session";
import { useSessionServices } from "../../lib/session/session-root";
import { CatalogBlock } from "./a2ui-blocks";
import { SurfaceComposition } from "./a2ui-form";
import { A2uiNode } from "./a2ui-nodes";
import { HtmlPage } from "./html-page";
import { VisualScope } from "./visual-scope";

export function SurfaceSlot({ data, threadId, near, form }: {
  data: unknown; threadId: string; near: boolean; form: SurfaceForm;
}) {
  const { origin, request, foreground } = useSession();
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
  const summary = header?.summary ?? partial?.summary;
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
  if (preview?.status === "removed" || (preview && !running && !committed) || !id) return null;
  if (header && "htmlPage" in header) return <HtmlPage surface={header} threadId={threadId} botId={botId} near={near} />;
  const noun = preview?.tool === HTML_RENDER_TOOL ? "page" : "visual";
  const status = preview?.status === "building" ? `Building ${noun}…` : preview?.status === "retrying" ? `Retrying ${noun}…`
    : preview?.status === "failed" ? `Could not build ${noun}.` : undefined;
  return <View testID={`visual-${id}`} className="gap-2 py-2">
    {closed && <Text className="font-semibold text-muted-foreground">Visual closed</Text>}
    {!closed && input && "components" in input && root ? <SurfaceComposition key={id} input={input} root={root}
      revision={committed?.revision ?? 1} preview={!committed} editable={editable} form={form} submit={submit}>
      {(rendered) => <VisualScope value={{ near, botId, revision: committed?.revision ?? 1 }}>
        <A2uiNode node={rendered} webUrl={webUrl} />
      </VisualScope>}
    </SurfaceComposition> : !closed && input && "template" in input ? <CatalogBlock block={input} />
      : summary && <Text selectable className="text-foreground">{summary}</Text>}
    {status && <Text accessibilityLiveRegion="polite" className="text-muted-foreground">{status}</Text>}
  </View>;
}

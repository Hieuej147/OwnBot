import { isInlineArtifactMedia } from "@ownbot/contracts";
import { useEffect, useState } from "react";
import type { HostRequest } from "../api/host";
import { useSession } from "../session/session";
import { base64 } from "./base64";
import type { PageMedia } from "./page-shell";

/** The files are copied into the page as text, so a page gets at most this much. */
const PAGE_MEDIA_BYTES = 20 * 1024 * 1024;

async function loadPageMedia(request: HostRequest, ids: readonly string[], signal: AbortSignal): Promise<PageMedia> {
  const media: PageMedia = {};
  let total = 0;
  for (const id of ids) {
    try {
      const response = await request(`/api/artifacts/${encodeURIComponent(id)}/content`, { signal });
      const type = response.headers.get("content-type") ?? "";
      const size = Number(response.headers.get("content-length") ?? 0);
      if (!response.ok || !isInlineArtifactMedia(type) || total + size > PAGE_MEDIA_BYTES) { await response.body?.cancel(); continue; }
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (total + bytes.byteLength > PAGE_MEDIA_BYTES) continue;
      total += bytes.byteLength;
      media[id] = { type, base64: base64(bytes) };
    } catch {
      // A deleted or unavailable file leaves its placeholder in the page.
      if (signal.aborted) break;
    }
  }
  return media;
}

/** Undefined until the files are loaded, so the page waits instead of showing gaps. */
export function usePageMedia(ids: readonly string[] | undefined, visible: boolean) {
  const { request, foreground } = useSession();
  const [loaded, setLoaded] = useState<{ ids: readonly string[]; media: PageMedia }>();
  useEffect(() => {
    if (!visible || !ids?.length || !foreground || foreground.aborted) return;
    const stop = new AbortController();
    const signal = AbortSignal.any([stop.signal, foreground]);
    void loadPageMedia(request, ids, signal).then((media) => { if (!signal.aborted) setLoaded({ ids, media }); });
    return () => stop.abort();
  }, [foreground, ids, request, visible]);
  return loaded?.ids === ids ? loaded?.media : undefined;
}

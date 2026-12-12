import { useEffect, useState } from "react";
import { loadPageMedia } from "../../api/artifacts";

/**
 * The bot files an html page references, fetched while the page is visible. Undefined until the
 * files for the current ids are loaded, so the page waits instead of rendering without them.
 */
export function usePageMedia(mediaIds: string[] | undefined, visible: boolean): Record<string, Blob> | undefined {
  const [loadedMedia, setLoadedMedia] = useState<{ ids: string[]; files: Record<string, Blob> }>();
  useEffect(() => {
    if (!visible || !mediaIds?.length) {
      setLoadedMedia(undefined);
      return;
    }
    const controller = new AbortController();
    void loadPageMedia(mediaIds, controller.signal).then((files) => {
      if (!controller.signal.aborted) setLoadedMedia({ ids: mediaIds, files });
    });
    return () => controller.abort();
  }, [visible, mediaIds]);
  return loadedMedia && loadedMedia.ids === mediaIds ? loadedMedia.files : undefined;
}

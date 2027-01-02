import { VISUAL_MEDIA_LIMITS } from "@ownbot/contracts";
import { uuid } from "expo";
import { Directory, File, FileMode, Paths } from "expo-file-system";
import { useEffect, useState } from "react";
import { View } from "react-native";
import { Text } from "../shared/text";
import { WebView } from "react-native-webview";
import { foregroundRequest, type HostRequest } from "../../lib/api/host";
import { useSession } from "../../lib/session/session";
import { Button } from "../shared/button";
import { MediaPlaceholder } from "./a2ui-blocks";

const extensions = new Map([
  ["video/mp4", "mp4"], ["video/webm", "webm"], ["audio/mpeg", "mp3"], ["audio/ogg", "ogg"],
  ["audio/wav", "wav"], ["audio/webm", "weba"], ["audio/mp4", "m4a"], ["audio/aac", "aac"],
]);

async function stagePlayer(request: HostRequest, id: string, kind: "video" | "audio", directory: Directory, signal: AbortSignal) {
  const response = await request(`/api/artifacts/${encodeURIComponent(id)}/content?inline=1`, { signal });
  const mime = response.headers.get("content-type") ?? "";
  const extension = extensions.get(mime);
  const cap = VISUAL_MEDIA_LIMITS[kind];
  if (!response.ok || !mime.startsWith(kind + "/") || !extension || !response.body || Number(response.headers.get("content-length")) > cap) {
    await response.body?.cancel();
    throw new Error("Media unavailable.");
  }
  signal.throwIfAborted();
  directory.create();
  const file = new File(directory, `media.${extension}`);
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    file.create();
    const handle = file.open(FileMode.WriteOnly);
    try {
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        signal.throwIfAborted();
        if (done) break;
        size += value.byteLength;
        if (size > cap) throw new Error("Media exceeds its size limit.");
        await handle.writeBytes(value);
      }
    } finally {
      handle.close();
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  signal.throwIfAborted();
  const page = new File(directory, "player.html");
  page.create();
  await page.write(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; media-src file:; style-src 'unsafe-inline'">
    <style>body{margin:0} ${kind}{display:block;width:100%;max-height:100vh}</style>
    <${kind} controls playsinline src="media.${extension}"></${kind}>`);
  signal.throwIfAborted();
  return page.uri;
}

/** Download using the signed-in API client, then give the player only its temporary local directory. */
export function ArtifactPlayer({ id, kind, title, description }: { id: string; kind: "video" | "audio"; title: string; description?: string | undefined }) {
  const { request, foreground } = useSession();
  const [opened, setOpened] = useState(false);
  const [player, setPlayer] = useState<{ page: string; directory: string; signal: AbortSignal }>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!opened || !foreground || foreground.aborted) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([foreground, controller.signal]);
    const directory = new Directory(Paths.cache, `visual-media-${uuid.v4()}`);
    const cleanup = () => {
      try { if (directory.exists) directory.delete(); } catch { /* The OS can evict cache files at any time. */ }
    };
    const staging = stagePlayer(foregroundRequest(request, foreground), id, kind, directory, signal).then((page) => {
      if (!signal.aborted) setPlayer({ page, directory: directory.uri, signal: foreground });
    }, () => {
      if (!signal.aborted) setFailed(true);
      cleanup();
    });
    const dispose = () => { controller.abort(); void staging.finally(cleanup).catch(() => {}); };
    foreground.addEventListener("abort", dispose, { once: true });
    return () => { foreground.removeEventListener("abort", dispose); dispose(); };
  }, [id, kind, opened, request, foreground]);

  if (failed) return <MediaPlaceholder title={title} alt={description} />;
  return <View className="gap-1">
    {description && <Text className="text-foreground">{description}</Text>}
    {!opened ? <Button label={`Load ${kind}`} secondary onPress={() => setOpened(true)} />
      : player && player.signal === foreground && !player.signal.aborted ? <View style={kind === "video" ? { aspectRatio: 16 / 9 } : { height: 60 }}>
        <WebView source={{ uri: player.page }} originWhitelist={["file://*"]} onShouldStartLoadWithRequest={({ url }) => url === player.page}
          allowingReadAccessToURL={player.directory} allowFileAccess allowFileAccessFromFileURLs={false} allowUniversalAccessFromFileURLs={false}
          javaScriptEnabled={false} allowsFullscreenVideo allowsInlineMediaPlayback mediaPlaybackRequiresUserAction
          setSupportMultipleWindows={false} webviewDebuggingEnabled={false} accessibilityLabel={title} onError={() => setFailed(true)} />
      </View> : <MediaPlaceholder loading />}
  </View>;
}

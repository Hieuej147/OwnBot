import type { HtmlPageSurface } from "@ownbot/contracts";
import { useQuery } from "@tanstack/react-query";
import { queryKeys } from "@ownbot/client-core";
import { useEffect, useState } from "react";
import { Alert, Modal, Pressable, View } from "react-native";
import { Text } from "../shared/text";
import { foregroundRequest } from "../../lib/api/host";
import { readSurface } from "../../lib/content/surface-api";
import { useSession } from "../../lib/session/session";
import { IconButton } from "../inbox/screen-header";
import { Button } from "../shared/button";
import { Icon } from "../shared/icon";
import { SafeArea } from "../shared/safe-area";
import { HtmlView } from "./html-view";
import { VisualFallback } from "./visual-fallback";
import { copyText } from "./primitives";

export function HtmlPage({ surface, threadId, botId, near }: { surface: HtmlPageSurface; threadId: string; botId: string | undefined; near: boolean }) {
  const { request, foreground } = useSession();
  const [large, setLarge] = useState(false);
  const visible = (near || large) && !!foreground && !foreground.aborted;
  const query = useQuery({
    queryKey: queryKeys.threadSurface(threadId, surface.surfaceId), enabled: visible, staleTime: Infinity, retry: false,
    queryFn({ signal }) {
      if (!foreground) throw new Error("Could not load the page.");
      return readSurface(foregroundRequest(request, foreground), threadId, surface.surfaceId, signal);
    },
  });
  const { data, refetch, isError } = query;
  const body = data && "html" in data ? data : undefined;
  const unavailable = isError && !body;
  const { htmlPage, summary, revision } = body ?? surface;
  const stale = !!body && body.revision < surface.revision;
  useEffect(() => { if (visible && stale) void refetch({ cancelRefetch: false }); }, [refetch, stale, surface.revision, visible]);
  const showOptions = () => Alert.alert(htmlPage.title ?? "Page options", undefined, [
    { text: "Cancel", style: "cancel" },
    { text: "Copy summary", onPress: () => copyText(summary) },
    { text: "Full screen", onPress: () => setLarge(true) },
  ]);
  const view = (full: boolean) => <HtmlView title={htmlPage.title ?? "HTML page"} html={body?.html} revision={revision}
    height={htmlPage.height} botId={botId} inline={!full} unavailable={unavailable}
    // Only one copy runs at a time.
    visible={visible && full === large} fallback={summary} mediaIds={body?.mediaArtifactIds} large={full} onReply={() => setLarge(false)} />;

  return <View testID={`page-${surface.surfaceId}`} className={unavailable ? "relative gap-1 rounded-md border border-border p-3 pr-14" : "relative gap-1"}>
    {unavailable && <><VisualFallback title={htmlPage.title} summary={summary} /><Button label="Try again" secondary onPress={() => { void refetch(); }} /></>}
    {!unavailable && view(false)}
    {!unavailable && htmlPage.title && <Text numberOfLines={1} className="text-xs text-muted-foreground">{htmlPage.title}</Text>}
    <Pressable accessibilityRole="button" accessibilityLabel="Page options" testID="page-options" onPress={showOptions}
      className="absolute right-1 top-1 z-10 size-11 items-center justify-center rounded-full bg-background/90 active:bg-muted">
      <Icon name="more" className="text-muted-foreground" />
    </Pressable>
    <Modal visible={large} animationType="slide" onRequestClose={() => setLarge(false)}>
      <SafeArea className="flex-1 bg-background">
        <View className="flex-row items-center gap-1 px-3 py-1">
          <IconButton icon="close" label="Close page" testID="page-close" onPress={() => setLarge(false)} />
          {htmlPage.title && <Text numberOfLines={1} className="flex-1 font-semibold text-foreground">{htmlPage.title}</Text>}
        </View>
        {large && view(true)}
      </SafeArea>
    </Modal>
  </View>;
}

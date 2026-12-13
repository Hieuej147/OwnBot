import type { HtmlPageSurface } from "@ownbot/contracts";
import { useQuery } from "@tanstack/react-query";
import { queryKeys } from "@ownbot/client-core";
import { useEffect, useState } from "react";
import { Modal, Text, View } from "react-native";
import { foregroundRequest } from "../../lib/api/host";
import { readSurface } from "../../lib/content/surface-api";
import { useSession } from "../../lib/session/session";
import { IconButton } from "../inbox/screen-header";
import { Button } from "../shared/button";
import { SafeArea } from "../shared/safe-area";
import { HtmlView } from "./html-view";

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
  const { htmlPage, summary, revision } = body ?? surface;
  const stale = !!body && body.revision < surface.revision;
  useEffect(() => { if (visible && stale) void refetch({ cancelRefetch: false }); }, [refetch, stale, surface.revision, visible]);
  const view = (full: boolean) => <HtmlView title={htmlPage.title} html={body?.html} revision={revision} height={htmlPage.height} botId={botId}
    // Only one copy runs at a time.
    visible={visible && full === large} fallback={summary} mediaIds={body?.mediaArtifactIds} large={full} onReply={() => setLarge(false)} />;

  return <View testID={`page-${surface.surfaceId}`} className="gap-1 py-2">
    <View className="flex-row items-center gap-1">
      <Text numberOfLines={1} className="flex-1 font-semibold text-foreground">{htmlPage.title}</Text>
      <IconButton icon="expand" label="Full screen" testID="page-full-screen" onPress={() => setLarge(true)} />
    </View>
    {isError && !body && <Button label="Could not load the page. Try again" secondary onPress={() => { void refetch(); }} />}
    {view(false)}
    <Modal visible={large} animationType="slide" onRequestClose={() => setLarge(false)}>
      <SafeArea className="flex-1 bg-background">
        <View className="flex-row items-center gap-1 px-3 py-1">
          <IconButton icon="close" label="Close page" testID="page-close" onPress={() => setLarge(false)} />
          <Text numberOfLines={1} className="flex-1 font-semibold text-foreground">{htmlPage.title}</Text>
        </View>
        {large && view(true)}
      </SafeArea>
    </Modal>
  </View>;
}

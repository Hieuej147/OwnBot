import { chatBranch, toThreadMessages } from "@ownbot/client-core";
import type { ContextCompactionMarker, ThreadContextReset, ThreadHistoryResponse } from "@ownbot/contracts";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useMemo, useState } from "react";
import { Pressable, View } from "react-native";
import { Text } from "../shared/text";
import { foregroundRequest, type HostRequest } from "../../lib/api/host";
import { earlierChatHistory } from "../../lib/chat/context";

export function useEarlierMessages(threadId: string, reset: ThreadContextReset | undefined, target: string | undefined,
  request: HostRequest, foreground: AbortSignal | undefined) {
  const [choice, setChoice] = useState<{ seq: number; expanded: boolean }>();
  const show = choice?.seq === reset?.resetSeq ? choice?.expanded : undefined;
  const query = useQuery({
    queryKey: ["mobile", "earlier-chat", threadId, reset?.resetSeq, target],
    enabled: !!foreground && !!reset && (show ?? !!target),
    queryFn: ({ signal }) => earlierChatHistory(foregroundRequest(request, foreground!), threadId, target, signal),
    retry: false,
  });
  const foundTarget = !!target && !!query.data?.messages.some(({ id }) => id === target);
  const expanded = show ?? foundTarget;
  const history = expanded ? query.data : undefined;
  const messages = useMemo(() => {
    if (!history) return [];
    const repository = toThreadMessages(history.messages.map(({ surfaces, interrupts, teachDraft, ...row }) => row), history.headId);
    return chatBranch(repository.messages, repository.headId);
  }, [history]);
  const loading = !!foreground && (show ?? !!target) && query.isFetching;
  const error = (show ?? !!target) && query.isError;
  const available = !!foreground || !!query.data;
  const { isSuccess: checked, isError, refetch } = query;
  const toggle = useCallback(() => {
    if (!reset) return;
    if (isError && expanded && foreground) { void refetch(); return; }
    setChoice({ seq: reset.resetSeq, expanded: !expanded });
  }, [expanded, foreground, isError, refetch, reset]);
  return useMemo(() => ({ messages, history, expanded, checked, foundTarget, loading, error, available, toggle }),
    [messages, history, expanded, checked, foundTarget, loading, error, available, toggle]);
}

export function ContextMarkers({ markers }: { markers: readonly ContextCompactionMarker[] | undefined }) {
  return markers?.map(({ seq }) => <View key={seq} testID={`context-compacted-${seq}`}
    className="my-2 flex-row items-center gap-2">
    <View className="h-px flex-1 bg-border" />
    <Text className="shrink text-center text-sm text-muted-foreground">Context compacted</Text>
    <View className="h-px flex-1 bg-border" />
  </View>);
}

export function ContextResetDivider({ reset, earlier }: { reset: NonNullable<ThreadHistoryResponse["reset"]>; earlier: ReturnType<typeof useEarlierMessages> }) {
  return <View testID="context-cleared" className="my-3 items-center gap-1 border-y border-border py-2">
    <Text className="text-center text-sm text-muted-foreground">Context cleared · {new Date(reset.clearedAt).toLocaleString()}</Text>
    {earlier.loading && <Text accessibilityLiveRegion="polite" className="text-sm text-muted-foreground">Loading earlier messages…</Text>}
    {earlier.error && <Text accessibilityRole="alert" className="text-sm text-destructive">Could not load earlier messages.</Text>}
    <Pressable accessibilityRole="button" accessibilityState={{ expanded: earlier.expanded, disabled: !earlier.available }}
      disabled={!earlier.available} testID="toggle-earlier-messages" onPress={earlier.toggle}
      className="min-h-11 justify-center px-3 disabled:opacity-50">
      <Text className="text-center text-sm text-foreground underline">{earlier.error && earlier.expanded ? "Retry earlier messages"
        : earlier.expanded ? "Hide earlier messages" : "Show earlier messages"}</Text>
    </Pressable>
  </View>;
}

import { AssistantRuntimeProvider } from "@assistant-ui/react-native";
import type { ThreadHistoryResponse, ThreadPage, ThreadRecord } from "@ownbot/contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useIsFocused, useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useState } from "react";
import { ActivityIndicator, KeyboardAvoidingView, Platform, StyleSheet, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import type { HostRequest } from "../../lib/api/host";
import { HostResponseError } from "../../lib/api/json";
import { useTheme } from "../../lib/appearance/theme";
import { useThreadRuntime } from "../../lib/chat/use-thread-runtime";
import { parseThreadId } from "../../lib/inbox/chat-link";
import { getChat, mobileChatsKey } from "../../lib/inbox/inbox";
import type { SavedChats } from "../../lib/saved/saved-chats";
import { useSession } from "../../lib/session/session";
import { useAuth, useSessionServices } from "../../lib/session/session-root";
import { ScreenHeader } from "../inbox/screen-header";
import { Button } from "../shared/button";
import { ChatComposer } from "./chat-composer";
import { Transcript } from "./transcript";

export function ChatRoute() {
  const { threadId } = useLocalSearchParams<{ threadId: string }>();
  const id = parseThreadId(threadId);
  const router = useRouter();
  const signedIn = useAuth().state.status === "signed-in";
  useEffect(() => {
    if (!id && signedIn) {
      if (router.canGoBack()) router.back();
      else router.replace("/");
    }
  }, [id, router, signedIn]);
  return id && signedIn ? <OpenChat key={id} id={id} /> : null;
}

function OpenChat({ id }: { id: string }) {
  const theme = useTheme();
  const router = useRouter();
  const focused = useIsFocused();
  const client = useQueryClient();
  const { request, foreground } = useSession();
  const { saved, lifetime, changes } = useSessionServices();
  const [cached, setCached] = useState<Awaited<ReturnType<SavedChats["readChat"]>>>();
  const chat = useQuery({ queryKey: ["mobile", "chat", id], enabled: focused && !!foreground,
    queryFn: ({ signal }) => getChat(request, id, signal), staleTime: 30_000 });
  const { refetch } = chat;
  const denied = chat.error instanceof HostResponseError && (chat.error.status === 404 || chat.error.status === 403);

  useEffect(() => {
    let mounted = true;
    void saved.readChat(id).then((value) => { if (mounted && !lifetime.aborted) setCached(value); });
    return () => { mounted = false; };
  }, [id, lifetime, saved]);
  useEffect(() => {
    if (denied) void saved.removeChat(id);
  }, [denied, id, saved]);
  useEffect(() => {
    if (!focused || !foreground) return;
    return changes.subscribe((change) => {
      if (change.topic === "ready" || change.topic === "safety" || (change.topic === "thread" && change.id === id)) {
        void refetch({ cancelRefetch: false });
      }
    });
  }, [changes, focused, foreground, id, refetch]);

  function back() { if (router.canGoBack()) router.back(); else router.replace("/"); }

  const listed = client.getQueryData<ThreadPage>(mobileChatsKey)?.threads.find((thread) => thread.id === id);
  const thread = chat.data ?? listed ?? cached?.thread;
  return (
    <SafeAreaView style={[styles.page, { backgroundColor: theme.background }]}>
      <KeyboardAvoidingView style={styles.page} behavior={Platform.OS === "ios" ? "padding" : undefined}>
        {thread && !denied ? <ChatScreen thread={thread} request={request} foreground={focused ? foreground : undefined}
          onBack={back} initial={cached?.history} /> : <>
          <ScreenHeader title="Chat" back={back} />
          {chat.isError ? <View style={styles.notice}>
            <Text accessibilityRole="alert" style={{ color: theme.error }}>
              {denied ? "Chat not found." : "Could not open the chat. Check your connection and try again."}
            </Text>
            {!denied && <Button label="Retry" onPress={() => { void refetch(); }} secondary disabled={!foreground} />}
          </View> : <ActivityIndicator color={theme.secondary} accessibilityLabel="Opening chat" />}
        </>}
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

export function ChatScreen({ thread, request, foreground, onBack, initial }: {
  thread: ThreadRecord;
  request: HostRequest;
  foreground: AbortSignal | undefined;
  onBack: () => void;
  initial?: ThreadHistoryResponse;
}) {
  const theme = useTheme();
  const { changes, saved } = useSessionServices();
  const chat = useThreadRuntime(thread, request, foreground, { changes, saved, initial });
  const [samples, setSamples] = useState(false);

  return (
    <AssistantRuntimeProvider runtime={chat.runtime}>
      <ScreenHeader title={thread.title || "Chat"} back={onBack} />
      {__DEV__ && <Button label={samples ? "Clear samples" : "Show 500 samples"} onPress={() => setSamples(!samples)} secondary />}
      <Transcript thread={chat.runtime.thread} threadId={thread.id} samples={samples} />
      {chat.missing ? <Text accessibilityRole="alert" style={[styles.notice, { color: theme.error }]}>Chat not found.</Text> :
        chat.showingSaved ? <Text accessibilityLiveRegion="polite" style={[styles.notice, { color: theme.secondary }]}>
          {chat.error ? "Showing saved messages. Check your connection to send." : "Showing saved messages while the chat syncs."}
        </Text> : !chat.ready && !chat.error && foreground ? (
          <Text accessibilityLiveRegion="polite" style={[styles.notice, { color: theme.secondary }]}>Loading chat…</Text>
        ) : null}
      {chat.error && !chat.showingSaved && (
        <View accessibilityRole="alert" accessibilityLiveRegion="polite" testID="chat-error" style={styles.notice}>
          <Text style={{ color: theme.error, fontWeight: "600" }}>{chat.error.title}</Text>
          <Text style={{ color: theme.text }}>{chat.error.hint}</Text>
        </View>
      )}
      <ChatComposer thread={thread} composer={chat.runtime.thread.composer} ready={chat.ready} historyVersion={chat.historyVersion}
        canStop={chat.canStop} stop={() => { void chat.stop(); }} />
    </AssistantRuntimeProvider>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1 }, notice: { paddingHorizontal: 16, paddingVertical: 8, gap: 8 },
});

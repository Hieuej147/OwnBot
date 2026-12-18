import { AssistantRuntimeProvider } from "@assistant-ui/react-native";
import { useAgUiInterrupts } from "@assistant-ui/react-ag-ui";
import type { Task, ThreadHistoryResponse, ThreadPage, ThreadRecord } from "@ownbot/contracts";
import { useQuery, useQueryClient, type InfiniteData } from "@tanstack/react-query";
import { useIsFocused, useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useLayoutEffect, useState, type ReactNode } from "react";
import { Text, View } from "react-native";
import type { HostRequest } from "../../lib/api/host";
import { HostResponseError } from "../../lib/api/json";
import { showInitialLoading } from "../../lib/appearance/initial-loading";
import { useThreadRuntime } from "../../lib/chat/use-thread-runtime";
import { useChatRead } from "../../lib/chat/use-chat-read";
import { useApprovalInbox, useSecretRequests } from "../../lib/approvals/queries";
import { foregroundRequest } from "../../lib/api/host";
import { parseThreadId } from "../../lib/inbox/chat-link";
import { getChat, mobileChatsKey } from "../../lib/inbox/inbox";
import type { SavedChats } from "../../lib/saved/saved-chats";
import { useSession } from "../../lib/session/session";
import { useAuth, useSessionServices } from "../../lib/session/session-root";
import { ChatActions } from "../inbox/chat-actions";
import { IconButton, ScreenHeader } from "../inbox/screen-header";
import { Button } from "../shared/button";
import { SafeArea } from "../shared/safe-area";
import { Skeleton } from "../shared/skeleton";
import { ChatComposer } from "./chat-composer";
import { VoiceCallScreen } from "../voice/voice-call";
import { allowMicrophone } from "../../lib/voice/audio";
import { useVoiceStatus } from "../../lib/voice/use-voice";
import { MessageMenuProvider } from "./message-menu";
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

export function OpenChat({ id, task, taskPanel, taskSubtitle, beforeComposer }: {
  id: string; task?: Task; taskPanel?: ReactNode; taskSubtitle?: ReactNode; beforeComposer?: ReactNode;
}) {
  const router = useRouter();
  const focused = useIsFocused();
  const client = useQueryClient();
  const { request, foreground } = useSession();
  const { saved, lifetime, changes } = useSessionServices();
  const [cached, setCached] = useState<Awaited<ReturnType<SavedChats["readChat"]>>>();
  const chat = useQuery({ queryKey: ["mobile", "chat", id], enabled: focused && !!foreground,
    queryFn: ({ signal }) => {
      if (!foreground) throw new DOMException("The app is in the background.", "AbortError");
      return getChat(foregroundRequest(request, foreground), id, signal);
    }, staleTime: 30_000 });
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

  function back() { if (router.canGoBack()) router.back(); else router.replace(task ? "/tasks" : "/"); }

  const listed = client.getQueryData<InfiniteData<ThreadPage>>(mobileChatsKey)?.pages
    .flatMap(({ threads }) => threads).find((thread) => thread.id === id);
  const thread = chat.data ?? listed ?? cached?.thread;
  return (
    <SafeArea className="flex-1 bg-background">
      {thread && !denied ? <ChatScreen thread={thread} request={request} foreground={focused ? foreground : undefined}
        focused={focused} onBack={back} initial={cached?.history} task={task} taskPanel={taskPanel} taskSubtitle={taskSubtitle} beforeComposer={beforeComposer} /> : <>
        <ScreenHeader title={task?.title ?? "Chat"} subtitle={taskSubtitle} back={back} />
        {chat.isError ? <View className="gap-2 px-4 py-2">
          <Text accessibilityRole="alert" className="text-destructive">
            {denied ? "Chat not found." : "Could not open the chat. Check your connection and try again."}
          </Text>
          {!denied && <Button label="Retry" onPress={() => { void refetch(); }} secondary disabled={!foreground} />}
        </View> : showInitialLoading(chat) && <Skeleton className="flex-1 justify-end px-4 py-3" label="Opening chat" layout="messages" />}
      </>}
    </SafeArea>
  );
}

function VisibleRunInterrupt({ id, onVisible }: { id: string | undefined; onVisible: (id: string | undefined) => void }) {
  const interrupts = useAgUiInterrupts();
  const visible = id && interrupts.some((interrupt) => interrupt.id === id) ? id : undefined;
  useLayoutEffect(() => { onVisible(visible); }, [onVisible, visible]);
  return null;
}

export function ChatScreen({ thread, request, foreground, focused, onBack, initial, task, taskPanel, taskSubtitle, beforeComposer }: {
  thread: ThreadRecord;
  request: HostRequest;
  foreground: AbortSignal | undefined;
  focused: boolean;
  onBack: () => void;
  initial?: ThreadHistoryResponse;
  task?: Task | undefined;
  taskPanel?: ReactNode;
  taskSubtitle?: ReactNode;
  beforeComposer?: ReactNode;
}) {
  const { changes, saved, attachmentDrafts } = useSessionServices();
  const chat = useThreadRuntime(thread, request, foreground, { changes, saved, initial, attachmentDrafts });
  const [options, setOptions] = useState(false);
  const [calling, setCalling] = useState(false);
  const [visibleSeq, setVisibleSeq] = useState<number>();
  const [visibleInterruptId, setVisibleInterruptId] = useState<string>();
  const approvals = useApprovalInbox();
  const secrets = useSecretRequests();
  const target = chat.readView?.readTarget;
  const interruptId = target?.kind === "interrupt" ? target.id : undefined;
  const waiting = !!interruptId && (visibleInterruptId === interruptId ||
    approvals.data?.some((item) => item.interruptId === interruptId) ||
    secrets.data?.some((item) => item.id === interruptId));
  const delivery = target?.kind === "delivery" ? chat.readView?.mailbox?.find((item) => item.deliveryId === target.id) : undefined;
  const readPosition = chat.readView?.readPosition;
  const displayed = interruptId ? !!waiting : readPosition !== undefined && visibleSeq === readPosition.seq;
  const suppressRead = useChatRead(thread.id, readPosition, focused, foreground, request, displayed && !task && !options && !calling);
  const endCall = useCallback(() => setCalling(false), []);
  const voice = useVoiceStatus().data?.enabled === true;
  const readOnly = !!task?.archivedAt;
  const loading = showInitialLoading({
    isPending: !!foreground && !chat.ready && !chat.error && !chat.missing,
    hasContent: initial !== undefined || chat.showingSaved || chat.historyVersion > 0,
  });

  return (
    <AssistantRuntimeProvider runtime={chat.runtime}>
      <VisibleRunInterrupt id={interruptId} onVisible={setVisibleInterruptId} />
      <ScreenHeader title={task?.title ?? (thread.title || "Chat")} subtitle={taskSubtitle} back={onBack}>
        {!task && voice && chat.ready && <IconButton icon="phone" label="Start voice call" testID="chat-call" onPress={() => { void allowMicrophone().then((granted) => { if (granted) setCalling(true); }); }} />}
        {task ? taskPanel : <IconButton icon="more" label="Chat options" testID="chat-options" onPress={() => setOptions(true)} />}
      </ScreenHeader>
      {options && <ChatActions thread={thread} onClose={() => setOptions(false)} onArchived={onBack} onMarkUnread={suppressRead} />}
      {calling && <VoiceCallScreen thread={thread} runtime={chat.runtime.thread} ready={chat.ready} historyVersion={chat.historyVersion} failed={!!chat.error} onClose={endCall} />}
      <MessageMenuProvider threadId={thread.id} botId={thread.botId} reactions={chat.reactions} settled={chat.ready} onReactions={chat.updateReactions}>
        <Transcript thread={chat.runtime.thread} threadId={thread.id} delivery={delivery} loading={loading} reportHistory={chat.reportHistory}
          readHead={chat.readView?.headId} readMessageId={target?.kind === "message" ? target.id : undefined}
          readSeq={readPosition?.seq} onVisibleSeq={setVisibleSeq} />
      </MessageMenuProvider>
      {chat.missing ? <Text accessibilityRole="alert" className="px-4 py-2 text-destructive">Chat not found.</Text> :
        chat.showingSaved ? <Text accessibilityLiveRegion="polite" className="px-4 py-2 text-muted-foreground">
          {chat.error ? "Showing saved messages. Check your connection to send." : "Showing saved messages while the chat syncs."}
        </Text> : null}
      {chat.error && !chat.showingSaved && task?.status !== "failed" && (
        <View accessibilityRole="alert" accessibilityLiveRegion="polite" testID="chat-error" className="gap-2 px-4 py-2">
          <Text className="font-semibold text-destructive">{chat.error.title}</Text>
          <Text className="text-foreground">{chat.error.hint}</Text>
        </View>
      )}
      {beforeComposer}
      {!readOnly && <ChatComposer thread={thread} runtime={chat.runtime.thread} ready={chat.ready} historyVersion={chat.historyVersion}
        foreground={foreground} queue={chat.readView?.queue}
        canStop={chat.canStop} stop={() => { void chat.stop(); }} />}
    </AssistantRuntimeProvider>
  );
}

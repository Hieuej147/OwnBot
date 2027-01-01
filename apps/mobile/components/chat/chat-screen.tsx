import { chatBranch, runFailure, toThreadMessages } from "@ownbot/client-core";
import { AssistantRuntimeProvider } from "@assistant-ui/react-native";
import { useAgUiInterrupts } from "@assistant-ui/react-ag-ui";
import type { Task, ThreadHistoryResponse, ThreadPage, ThreadRecord } from "@ownbot/contracts";
import { useQuery, useQueryClient, type InfiniteData } from "@tanstack/react-query";
import { useIsFocused, useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentProps, type ReactNode } from "react";
import { View } from "react-native";
import { Text } from "../shared/text";
import type { HostRequest } from "../../lib/api/host";
import { HostResponseError } from "../../lib/api/json";
import { showInitialLoading } from "../../lib/appearance/initial-loading";
import { useThreadRuntime } from "../../lib/chat/use-thread-runtime";
import { ToolAppCatalog, useToolAppCatalog } from "../../lib/chat/tool-app-catalog";
import { useChatRead } from "../../lib/chat/use-chat-read";
import { useApprovalInbox, useSecretRequests } from "../../lib/approvals/queries";
import { foregroundRequest } from "../../lib/api/host";
import { parseChatMessageId, parseThreadId } from "../../lib/inbox/chat-link";
import { getChat, mobileChatsKey } from "../../lib/inbox/inbox";
import { useBots } from "../../lib/inbox/use-inbox";
import type { SavedChats } from "../../lib/saved/saved-chats";
import { useSession } from "../../lib/session/session";
import { useAuth, useSessionServices } from "../../lib/session/session-root";
import { ChatActions } from "../inbox/chat-actions";
import { IconButton, ScreenHeader } from "../inbox/screen-header";
import { Button } from "../shared/button";
import type { BotAvatar } from "../shared/bot-avatar";
import { SafeArea } from "../shared/safe-area";
import { Skeleton } from "../shared/skeleton";
import { ChatComposer } from "./chat-composer";
import { VoiceCallScreen } from "../voice/voice-call";
import { allowMicrophone } from "../../lib/voice/audio";
import { useVoiceStatus } from "../../lib/voice/use-voice";
import { MessageMenuProvider } from "./message-menu";
import { Transcript, type TranscriptHandle } from "./transcript";

export function ChatRoute() {
  const { threadId, messageId } = useLocalSearchParams<{ threadId: string; messageId?: string }>();
  const id = parseThreadId(threadId);
  const router = useRouter();
  const signedIn = useAuth().state.status === "signed-in";
  useEffect(() => {
    if (!id && signedIn) {
      if (router.canGoBack()) router.back();
      else router.replace("/");
    }
  }, [id, router, signedIn]);
  return id && signedIn ? <OpenChat key={id} id={id} targetMessage={parseChatMessageId(messageId)} /> : null;
}

export function OpenChat({ id, task, taskPanel, taskSubtitle, taskWaitingStatus, taskFailure, beforeComposer, targetMessage }: {
  id: string; targetMessage?: string | undefined; task?: Task; taskPanel?: (openChatOptions: (() => void) | undefined) => ReactNode;
  taskSubtitle?: ReactNode; taskWaitingStatus?: ReactNode; taskFailure?: (bot: ComponentProps<typeof BotAvatar>["bot"]) => ReactNode; beforeComposer?: ReactNode;
}) {
  const router = useRouter();
  const focused = useIsFocused();
  const client = useQueryClient();
  const { request, foreground } = useSession();
  const { saved, lifetime, changes } = useSessionServices();
  // The saved copy draws on the first frame; the queued read below replaces it with the checked copy.
  const [cached, setCached] = useState<Awaited<ReturnType<SavedChats["readChat"]>>>(() => saved.peekChat(id));
  const chat = useQuery({ queryKey: ["mobile", "chat", id], enabled: focused && !!foreground,
    queryFn: ({ signal }) => {
      if (!foreground) throw new DOMException("The app is in the background.", "AbortError");
      return getChat(foregroundRequest(request, foreground), id, signal);
    }, staleTime: Infinity });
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
      if (change.topic === "chat-sync-fallback" || change.topic === "safety" || (change.topic === "thread" && change.id === id)) {
        void refetch({ cancelRefetch: false });
      }
    });
  }, [changes, focused, foreground, id, refetch]);

  function back() { if (router.canGoBack()) router.back(); else router.replace(task ? "/tasks" : "/"); }

  const pages = client.getQueryData<InfiniteData<ThreadPage>>(mobileChatsKey)?.pages;
  const listed = useMemo(() => {
    for (const page of pages ?? []) {
      const thread = page.threads.find((row) => row.id === id);
      if (thread) return thread;
    }
  }, [id, pages]);
  const thread = chat.data ?? listed ?? cached?.thread;
  return (
    <SafeArea className="flex-1 bg-background">
      {thread && !denied ? <ChatScreen thread={thread} request={request} foreground={foreground}
        focused={focused} onBack={back} initial={cached?.history} task={task} taskPanel={taskPanel} taskSubtitle={taskSubtitle}
        taskWaitingStatus={taskWaitingStatus} taskFailure={taskFailure} beforeComposer={beforeComposer} targetMessage={targetMessage} /> : <>
        <ScreenHeader title={task?.title ?? "Chat"} subtitle={taskSubtitle} back={back} />
        {taskWaitingStatus}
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

export function ChatScreen({ thread, request, foreground, focused, onBack, initial, task, taskPanel, taskSubtitle, taskWaitingStatus, taskFailure, beforeComposer, targetMessage }: {
  thread: ThreadRecord;
  request: HostRequest;
  foreground: AbortSignal | undefined;
  focused: boolean;
  onBack: () => void;
  initial?: ThreadHistoryResponse;
  task?: Task | undefined;
  taskPanel?: (openChatOptions: (() => void) | undefined) => ReactNode;
  taskSubtitle?: ReactNode;
  taskWaitingStatus?: ReactNode;
  taskFailure?: (bot: ComponentProps<typeof BotAvatar>["bot"]) => ReactNode;
  beforeComposer?: ReactNode;
  targetMessage?: string | undefined;
}) {
  const { changes, saved, attachmentDrafts } = useSessionServices();
  const apps = useToolAppCatalog(thread.botId, focused);
  const bot = useBots(focused).data?.find(({ id }) => id === thread.botId) ?? { id: thread.botId, name: "Bot", avatar: null };
  const chat = useThreadRuntime(thread, request, foreground, { changes, saved, initial, attachmentDrafts });
  const threadRuntime = chat.runtime.thread;
  const running = useSyncExternalStore(threadRuntime.subscribe, () => threadRuntime.getState().isRunning);
  const [version, setVersion] = useState<{ id: string | undefined; target: string | undefined }>();
  const history = chat.history;
  const repository = useMemo(() => history && toThreadMessages(history.messages, history.headId), [history]);
  const historyBranch = useMemo(() => {
    if (!repository) return;
    const { messages, headId } = repository;
    return { ids: new Set(messages.map(({ message }) => message.id)), current: new Set(chatBranch(messages, headId).map(({ id }) => id)) };
  }, [repository]);
  const linkVersion = targetMessage && historyBranch?.ids.has(targetMessage) && !historyBranch.current.has(targetMessage) ? targetMessage : undefined;
  const chosenVersion = version?.target === targetMessage ? version : undefined;
  const selectedVersion = chosenVersion ? chosenVersion.id : linkVersion;
  const alternate = !running && selectedVersion && historyBranch?.ids.has(selectedVersion) && !historyBranch.current.has(selectedVersion)
    ? selectedVersion : undefined;
  const selectVersion = useCallback((id: string) => setVersion({ id, target: targetMessage }), [targetMessage]);
  useEffect(() => {
    if (running) setVersion((previous) => previous?.id ? { id: undefined, target: targetMessage } : previous);
  }, [running, targetMessage]);
  const [options, setOptions] = useState(false);
  const [calling, setCalling] = useState(false);
  const transcript = useRef<TranscriptHandle>(null);
  const approvalLink = useRef<((id: string) => void) | null>(null);
  const openApproval = useCallback((id: string) => approvalLink.current?.(id), []);
  const onSend = useCallback(() => transcript.current?.releaseJump(), []);
  const [visibleSeq, setVisibleSeq] = useState<number>();
  const [visibleInterruptId, setVisibleInterruptId] = useState<string>();
  const approvals = useApprovalInbox();
  const secrets = useSecretRequests();
  const target = chat.readView?.readTarget;
  const interruptId = target?.kind === "interrupt" ? target.id : undefined;
  const waiting = !!interruptId && (visibleInterruptId === interruptId ||
    approvals.data?.some((item) => item.interruptId === interruptId) ||
    secrets.data?.some((item) => item.id === interruptId));
  const awaitingAnswer = waiting || approvals.data?.some((item) => item.threadId === thread.id) ||
    secrets.data?.some((item) => item.threadId === thread.id);
  const delivery = target?.kind === "delivery" ? chat.readView?.mailbox?.find((item) => item.deliveryId === target.id) : undefined;
  const readPosition = chat.readView?.readPosition;
  const displayed = interruptId ? !!waiting : readPosition !== undefined && visibleSeq === readPosition.seq;
  const suppressRead = useChatRead(thread.id, readPosition, focused, foreground, request, displayed && !task && !options && !calling && !alternate);
  const endCall = useCallback(() => setCalling(false), []);
  const voice = useVoiceStatus().data?.enabled === true;
  const readOnly = !!task?.archivedAt || !!thread.archivedAt;
  const loading = showInitialLoading({
    isPending: !!foreground && !chat.ready && !chat.error && !chat.missing,
    hasContent: initial !== undefined || chat.showingSaved || chat.historyVersion > 0,
  });

  return (
    <AssistantRuntimeProvider runtime={chat.runtime}>
      <VisibleRunInterrupt id={interruptId} onVisible={setVisibleInterruptId} />
      <ScreenHeader title={task?.title ?? (thread.title || "Chat")} subtitle={taskSubtitle} back={onBack}>
        {!task && voice && chat.ready && !alternate && <IconButton icon="phone" label="Start voice call" testID="chat-call" onPress={() => { void allowMicrophone().then((granted) => { if (granted) setCalling(true); }); }} />}
        {taskPanel?.(history?.contextCompaction ? () => setOptions(true) : undefined)}
        {!task && <IconButton icon="more" label="Chat options" testID="chat-options" onPress={() => setOptions(true)} />}
      </ScreenHeader>
      {taskWaitingStatus}
      {options && <ChatActions thread={thread} onClose={() => setOptions(false)} onArchived={onBack} onMarkUnread={suppressRead}
        context={{ data: history?.contextCompaction, foreground, isTask: !!task, onChanged: chat.refreshContext,
          blocked: readOnly || !chat.ready || running || !!history?.activeRun || !!awaitingAnswer || !!alternate || !!history?.contextCompaction?.awaitingApproval }} />}
      {calling && <VoiceCallScreen thread={thread} runtime={chat.runtime.thread} ready={chat.ready} historyVersion={chat.historyVersion}
        failed={!!chat.error} onClose={endCall} onSend={onSend} />}
      <MessageMenuProvider threadId={thread.id} botId={thread.botId} reactions={chat.reactions} settled={chat.ready && !alternate} onReactions={chat.updateReactions}>
        <ToolAppCatalog.Provider value={apps}>
          <Transcript ref={transcript} bot={bot} thread={chat.runtime.thread} threadId={thread.id} runId={chat.runId} delivery={delivery} loading={loading} history={history} repository={repository}
            request={request} foreground={foreground} targetMessage={selectedVersion ?? (chosenVersion ? undefined : targetMessage)}
            branchSelection={alternate} onSelectVersion={selectVersion} onApproval={readOnly ? undefined : openApproval}
            waitingApproval={awaitingAnswer}
            taskFailure={taskFailure?.(bot)}
            stopped={chat.error && !chat.showingSaved ? `${chat.error.title}. ${chat.error.hint}` : undefined}
            stoppedFailure={chat.error && "kind" in chat.error ? runFailure(chat.error.kind) : undefined}
            readHead={chat.readView?.headId} readMessageId={target?.kind === "message" ? target.id : undefined}
            readSeq={readPosition?.seq} onVisibleSeq={setVisibleSeq} />
        </ToolAppCatalog.Provider>
      </MessageMenuProvider>
      {chat.missing ? <Text accessibilityRole="alert" className="px-4 py-2 text-destructive">Chat not found.</Text> :
        chat.showingSaved ? <Text accessibilityLiveRegion="polite" className="px-4 py-2 text-muted-foreground">
          {chat.error ? "Showing saved messages. Check your connection to send." : "Showing saved messages while the chat syncs."}
        </Text> : null}
      {alternate && <View className="gap-2 px-4 py-2">
        <Text className="text-sm text-muted-foreground">Viewing an earlier version.</Text>
        <Button label="Return to current conversation" testID="chat-current-version" secondary
          onPress={() => setVersion({ id: undefined, target: targetMessage })} />
      </View>}
      {beforeComposer}
      {!readOnly && <ChatComposer thread={thread} runtime={chat.runtime.thread} ready={chat.ready && !alternate} historyVersion={chat.historyVersion}
        foreground={foreground} queue={chat.readView?.queue} onSend={onSend} approvalLink={approvalLink}
        canStop={chat.canStop} stop={() => { void chat.stop(); }} />}
    </AssistantRuntimeProvider>
  );
}

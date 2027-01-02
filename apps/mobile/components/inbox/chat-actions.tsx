import { canClearChatContext, clearContextDescription, contextCompactionOptions, queryKeys } from "@ownbot/client-core";
import type { ThreadHistoryResponse, ThreadRecord } from "@ownbot/contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "expo-router";
import { useState } from "react";
import { View } from "react-native";
import { Text } from "../shared/text";
import { foregroundRequest } from "../../lib/api/host";
import { clearChatContext, compactChatContext } from "../../lib/chat/context";
import { HostResponseError } from "../../lib/api/json";
import { archiveChat, cacheChatUnread, mobileChatsKey, openInbox, renameChat, updateChatReadState } from "../../lib/inbox/inbox";
import { useBots } from "../../lib/inbox/use-inbox";
import { useSession } from "../../lib/session/session";
import { useSessionServices } from "../../lib/session/session-root";
import { Button } from "../shared/button";
import { Sheet, SheetItem, TextField } from "../shared/form";

/** Rename, bot settings and archive for one chat. */
export function ChatActions({ thread, onClose, onArchived, onMarkUnread, context }: {
  context?: { data: ThreadHistoryResponse["contextCompaction"]; blocked: boolean; isTask: boolean; foreground: AbortSignal | undefined; onChanged: () => void };
  thread: ThreadRecord; onClose: () => void; onArchived: () => void; onMarkUnread?: () => void;
}) {
  const router = useRouter();
  const client = useQueryClient();
  const { request, foreground } = useSession();
  const { changes, saved } = useSessionServices();
  const { data: bots } = useBots(!context?.isTask);
  const hasComputer = bots?.find(({ id }) => id === thread.botId)?.runtime?.kind === "cli";
  const [title, setTitle] = useState<string>();
  const [confirming, setConfirming] = useState(false);
  const [clearConfirm, setClearConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [changingContext, setChangingContext] = useState(false);
  const [error, setError] = useState<string>();

  const contextForeground = context?.foreground;
  const main = useQuery({
    queryKey: queryKeys.defaultThread(thread.botId),
    enabled: !!contextForeground && context?.isTask === false && !thread.archivedAt,
    queryFn: async ({ signal }) => (await openInbox(foregroundRequest(request, contextForeground!), thread.botId, signal)).id,
    staleTime: Infinity,
    retry: false,
  });
  const isMain = !!context && main.data === thread.id && !thread.archivedAt;
  const blocked = !contextForeground || !!context?.blocked || busy || changingContext || !!thread.archivedAt;
  const compact = context?.data && contextCompactionOptions(context.data, blocked);

  async function updateContext(action: "clear" | "compact") {
    if (!contextForeground || contextForeground.aborted || (action === "clear" ? !canClearChatContext(isMain, blocked) : !compact?.canCompact)) return;
    setChangingContext(true);
    setError(undefined);
    try {
      const send = foregroundRequest(request, contextForeground);
      if (action === "clear") await clearChatContext(send, thread.id);
      else await compactChatContext(send, thread.id);
      if (!contextForeground.aborted) {
        context?.onChanged();
        onClose();
      }
    } catch (cause) {
      if (!contextForeground.aborted) {
        setError(action === "compact" ? "Could not start compaction. Try again when the chat is idle."
          : cause instanceof HostResponseError && cause.status === 409 ? "Wait until the chat is idle, then try again."
          : "Could not clear the chat context.");
      }
    } finally {
      setChangingContext(false);
    }
  }

  async function run(action: () => Promise<void>, failure: string) {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await action();
      void client.invalidateQueries({ queryKey: mobileChatsKey });
    } catch (cause) {
      setError(cause instanceof HostResponseError && cause.code === "thread_inbox" ? "This is the bot's main chat. It cannot be archived." : failure);
      setBusy(false);
    }
  }
  const rename = () => run(async () => {
    const next = await renameChat(request, thread.id, title!.trim());
    client.setQueryData(["mobile", "chat", thread.id], next);
    onClose();
  }, "Could not rename the chat. Try again.");
  const archive = () => run(async () => {
    await archiveChat(request, thread.id);
    void saved.removeChat(thread.id);
    onClose();
    onArchived();
  }, "Could not archive the chat. Try again.");
  const markUnread = () => run(async () => {
    if (!foreground || foreground.aborted) return;
    onMarkUnread?.();
    const state = await updateChatReadState(request, thread.id, { action: "unread" }, foreground);
    if (foreground.aborted) return;
    cacheChatUnread(client, thread.id, state.unread);
    void saved.updateUnread(thread.id, state.unread, foreground);
    changes.publish({ topic: "thread", id: thread.id });
    onClose();
  }, "Could not mark the chat unread. Try again.");

  return <Sheet title={clearConfirm ? "Clear context?" : context?.isTask ? "Chat options" : thread.title || "New chat"} open onClose={changingContext ? () => {} : onClose}>
    {clearConfirm ? <View className="gap-3 px-3 py-1">
      <Text className="text-foreground">{clearContextDescription}</Text>
      <Button label="Clear context" testID="chat-clear-context-confirm" disabled={!canClearChatContext(isMain, blocked)}
        onPress={() => { void updateContext("clear"); }} />
      <Button label="Cancel" secondary disabled={changingContext} onPress={() => { setClearConfirm(false); setError(undefined); }} />
    </View> : title !== undefined ? <View className="gap-3 px-3 py-1">
      <TextField label="Chat name" testID="chat-name" autoFocus value={title} maxLength={200} editable={!busy} onChangeText={setTitle} />
      <Button label="Save" testID="chat-name-save" disabled={busy || !title.trim()} onPress={() => { void rename(); }} />
    </View> : confirming ? <View className="gap-3 px-3 py-1">
      <Text className="text-foreground">The chat leaves your list. The host keeps its history. An external agent is asked to delete its own data for this chat.</Text>
      <Button label="Archive chat" testID="chat-archive-confirm" disabled={busy} onPress={() => { void archive(); }} />
      <Button label="Cancel" secondary disabled={busy} onPress={onClose} />
    </View> : <>
      {compact && <SheetItem icon="tool" label="Compact context" testID="chat-compact-context" disabled={!compact.canCompact}
        detail={context?.data?.supported && compact.lowUsage ? "Nothing to compact yet." : undefined}
        onPress={() => { void updateContext("compact"); }} />}
      {isMain && <SheetItem icon="refresh" label="Clear context" testID="chat-clear-context" disabled={!canClearChatContext(isMain, blocked)}
        onPress={() => { setError(undefined); setClearConfirm(true); }} />}
      {!context?.isTask && <>
        <SheetItem icon="file" label="Rename" testID="chat-rename" disabled={busy || changingContext} onPress={() => setTitle(thread.title ?? "")} />
        <SheetItem icon="chat" label="Mark as unread" testID="chat-mark-unread" disabled={busy || changingContext || !foreground} onPress={() => { void markUnread(); }} />
        <SheetItem icon="settings" label="Bot settings" testID="chat-bot-settings" disabled={busy || changingContext}
          onPress={() => { onClose(); router.push({ pathname: "/bot/[botId]", params: { botId: thread.botId } }); }} />
        {hasComputer && <SheetItem icon="computer" label="Bot's computer" testID="chat-computer" disabled={busy || changingContext}
          onPress={() => { onClose(); router.push({ pathname: "/bot/[botId]/computer", params: { botId: thread.botId } }); }} />}
        <SheetItem icon="close" label="Archive chat" testID="chat-archive" disabled={busy || changingContext} destructive onPress={() => setConfirming(true)} />
      </>}
    </>}
    {error && <Text accessibilityRole="alert" className="px-3 py-2 text-destructive">{error}</Text>}
  </Sheet>;
}

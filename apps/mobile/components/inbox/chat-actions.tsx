import type { ThreadRecord } from "@ownbot/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "expo-router";
import { useState } from "react";
import { Text, View } from "react-native";
import { HostResponseError } from "../../lib/api/json";
import { archiveChat, cacheChatUnread, mobileChatsKey, renameChat, updateChatReadState } from "../../lib/inbox/inbox";
import { useSession } from "../../lib/session/session";
import { useSessionServices } from "../../lib/session/session-root";
import { Button } from "../shared/button";
import { Sheet, SheetItem, TextField } from "../shared/form";

/** Rename, bot settings and archive for one chat. */
export function ChatActions({ thread, onClose, onArchived, onMarkUnread }: {
  thread: ThreadRecord; onClose: () => void; onArchived: () => void; onMarkUnread?: () => void;
}) {
  const router = useRouter();
  const client = useQueryClient();
  const { request, foreground } = useSession();
  const { changes, saved } = useSessionServices();
  const [title, setTitle] = useState<string>();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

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

  return <Sheet title={thread.title || "New chat"} open onClose={onClose}>
    {title !== undefined ? <View className="gap-3 px-3 py-1">
      <TextField label="Chat name" testID="chat-name" autoFocus value={title} maxLength={200} editable={!busy} onChangeText={setTitle} />
      <Button label="Save" testID="chat-name-save" disabled={busy || !title.trim()} onPress={() => { void rename(); }} />
    </View> : confirming ? <View className="gap-3 px-3 py-1">
      <Text className="text-foreground">The chat leaves your list. The host keeps its history.</Text>
      <Button label="Archive chat" testID="chat-archive-confirm" disabled={busy} onPress={() => { void archive(); }} />
      <Button label="Cancel" secondary disabled={busy} onPress={onClose} />
    </View> : <>
      <SheetItem icon="file" label="Rename" testID="chat-rename" onPress={() => setTitle(thread.title ?? "")} />
      <SheetItem icon="chat" label="Mark as unread" testID="chat-mark-unread" disabled={busy || !foreground} onPress={() => { void markUnread(); }} />
      <SheetItem icon="settings" label="Bot settings" testID="chat-bot-settings"
        onPress={() => { onClose(); router.push({ pathname: "/bot/[botId]", params: { botId: thread.botId } }); }} />
      <SheetItem icon="computer" label="Bot's computer" testID="chat-computer"
        onPress={() => { onClose(); router.push({ pathname: "/bot/[botId]/computer", params: { botId: thread.botId } }); }} />
      <SheetItem icon="close" label="Archive chat" testID="chat-archive" destructive onPress={() => setConfirming(true)} />
    </>}
    {error && <Text accessibilityRole="alert" className="px-3 py-2 text-destructive">{error}</Text>}
  </Sheet>;
}

import type { PendingChatQueueItem } from "@ownbot/contracts";
import { useEffect, useRef, useState } from "react";
import { ScrollView, View } from "react-native";
import { Text, TextInput } from "../shared/text";
import { foregroundRequest } from "../../lib/api/host";
import { changeQueuedChatMessage, type ChatQueueAction } from "../../lib/chat/chat-queue";
import { useSession } from "../../lib/session/session";
import { Button } from "../shared/button";

export function QueuedChatMessages({ threadId, queue, foreground }: {
  threadId: string; queue: readonly PendingChatQueueItem[]; foreground?: AbortSignal;
}) {
  const { request } = useSession();
  const [editing, setEditing] = useState<{ id: string; text: string }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const scope = useRef<AbortSignal | undefined>(undefined);
  useEffect(() => {
    if (!foreground || foreground.aborted) return;
    const controller = new AbortController();
    scope.current = AbortSignal.any([foreground, controller.signal]);
    return () => { controller.abort(); scope.current = undefined; };
  }, [foreground, threadId]);

  async function act(id: string, action: ChatQueueAction) {
    const active = scope.current;
    if (!active || active.aborted || busy) return;
    setError(undefined);
    setBusy(true);
    try {
      await changeQueuedChatMessage(foregroundRequest(request, active), threadId, id, action, active);
      setEditing(undefined);
    } catch {
      if (!active.aborted) setError("Could not update the queued message.");
    } finally {
      setBusy(false);
    }
  }

  return <ScrollView accessibilityLabel="Queued messages" keyboardShouldPersistTaps="handled" className="max-h-36">
    <View className="gap-2">
      <Text className="text-sm font-semibold text-foreground">Queued messages</Text>
      {error && <Text accessibilityRole="alert" className="text-sm text-destructive">{error}</Text>}
      {queue.map((item) => <View key={item.id} className="gap-1 rounded-xl border border-border bg-card p-2">
        {editing?.id === item.id
          ? <TextInput accessibilityLabel="Edit queued message" className="min-h-12 rounded border border-border px-2 text-foreground"
            multiline editable={!busy} value={editing.text} onChangeText={(text) => setEditing({ id: item.id, text })} />
          : <Text numberOfLines={2} className="text-foreground">{item.text || (item.attachments?.length ? "Files" : "")}</Text>}
        {item.attachments?.map(({ artifactId, name }) => <Text key={artifactId} numberOfLines={1} className="text-sm text-muted-foreground">{name}</Text>)}
        {item.status === "steering" ? <Text className="text-sm text-muted-foreground">Steering…</Text> :
          <View className="flex-row flex-wrap gap-1">
            {editing?.id === item.id ? <>
              {item.attachments?.length ? <Text className="w-full text-sm text-muted-foreground">Files will be kept.</Text> : null}
              <Button label="Save" disabled={busy || !foreground || (!editing.text.trim() && !item.attachments?.length)}
                onPress={() => { void act(item.id, { kind: "edit", text: editing.text }); }} />
              <Button label="Cancel edit" secondary onPress={() => setEditing(undefined)} />
            </> : <>
              <Button label="Edit" secondary disabled={busy || !foreground} onPress={() => setEditing({ id: item.id, text: item.text })} />
              <Button label="Move first" secondary disabled={busy || !foreground} onPress={() => { void act(item.id, { kind: "move-first" }); }} />
              <Button label="Remove" secondary disabled={busy || !foreground} onPress={() => { void act(item.id, { kind: "cancel" }); }} />
            </>}
          </View>}
      </View>)}
    </View>
  </ScrollView>;
}

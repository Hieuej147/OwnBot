import { insertMention, mentionOptions, mentionQuery, sendAttempt, wireText, type PickedMention, type SendAttempt } from "@ownbot/client-core";
import { CHANNEL_MESSAGE_MAX_CHARACTERS, EVERYONE_MENTION, plainMentionText, type ChannelMessage } from "@ownbot/contracts";
import { uuid } from "expo";
import { useEffect, useRef, useState, type ComponentRef } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { Text, TextInput } from "../shared/text";
import { groupFailure, sendToGroup } from "../../lib/groups/api";
import { useSession } from "../../lib/session/session";
import { useSessionServices } from "../../lib/session/session-root";
import { IconButton } from "../inbox/screen-header";
import { Icon } from "../shared/icon";
import { authorName } from "./group-message";

const round = "size-11 items-center justify-center rounded-full active:opacity-80 disabled:opacity-40";

export function GroupComposer({ groupId, members, replyTo, onReplyDone, onSent, onStopAll }: {
  groupId: string; members: readonly PickedMention[]; replyTo: ChannelMessage | undefined; onReplyDone: () => void; onSent: () => Promise<void>;
  onStopAll: (() => void) | undefined;
}) {
  const { request, foreground } = useSession();
  const { drafts } = useSessionServices();
  const draftKey = `group:${groupId}`;
  const [text, setText] = useState(() => drafts.get(draftKey) ?? "");
  const [picks, setPicks] = useState<readonly PickedMention[]>([]);
  const [caret, setCaret] = useState(text.length);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string>();
  const failed = useRef<SendAttempt | null>(null);
  const input = useRef<ComponentRef<typeof TextInput>>(null);
  useEffect(() => { if (text) drafts.set(draftKey, text); else drafts.delete(draftKey); }, [draftKey, drafts, text]);
  useEffect(() => { if (replyTo) input.current?.focus(); }, [replyTo]);
  const query = mentionQuery(text, caret);
  const options = query ? mentionOptions(members, query.query) : [];

  function pick(option: (typeof options)[number]) {
    if (!query) return;
    const next = insertMention(text, query.start, caret, option.kind === "everyone" ? EVERYONE_MENTION.slice(1) : option.member.name);
    if (option.kind === "member") setPicks([...picks.filter(({ botId }) => botId !== option.member.botId), option.member]);
    setText(next.text);
    setCaret(next.caret);
  }

  async function send() {
    if (sending || !text.trim() || !foreground) return;
    // The same text after a failure reuses its ID, so the host stores the message once.
    const attempt = sendAttempt(failed.current, { text: wireText(text, picks), replyToMessageId: replyTo?.id ?? null }, () => uuid.v4());
    setSending(true);
    setError(undefined);
    try {
      await sendToGroup(request, groupId, attempt);
      failed.current = null;
      setText("");
      setPicks([]);
      setCaret(0);
      onReplyDone();
      void onSent();
    } catch (cause) { failed.current = attempt; setError(groupFailure(cause)); }
    finally { setSending(false); }
  }

  return <View className="gap-2 bg-background px-3 pb-3 pt-1.5">
    {options.length > 0 && <ScrollView horizontal keyboardShouldPersistTaps="handled" showsHorizontalScrollIndicator={false} contentContainerClassName="gap-2">
      {options.map((option) => {
        const name = option.kind === "everyone" ? "everyone" : option.member.name;
        return <Pressable key={option.kind === "everyone" ? "everyone" : option.member.botId} accessibilityRole="button" accessibilityLabel={`Mention ${name}`}
          testID={`mention-${name}`} onPress={() => pick(option)} className="min-h-11 justify-center rounded-full border border-border bg-card px-4 active:bg-muted">
          <Text className="font-medium text-foreground">@{name}</Text>
        </Pressable>;
      })}
    </ScrollView>}
    {replyTo && <View className="flex-row items-center rounded-xl bg-muted pl-3">
      <Text numberOfLines={1} className="flex-1 text-sm text-foreground">Reply to {authorName(replyTo)}: {plainMentionText(replyTo.text)}</Text>
      <IconButton icon="close" label="Cancel reply" onPress={onReplyDone} />
    </View>}
    {error && <Text accessibilityRole="alert" className="text-destructive">{error}</Text>}
    <View className="flex-row items-end gap-1 rounded-[28px] border border-border bg-card p-1.5 shadow-sm">
      <TextInput ref={input} accessibilityLabel="Message" testID="group-input" multiline value={text} maxLength={CHANNEL_MESSAGE_MAX_CHARACTERS} editable={!sending}
        placeholder={members.length > 1 ? "Message, or @ a bot…" : "Message…"} placeholderTextColorClassName="accent-muted-foreground"
        onChangeText={(next) => { setError(undefined); setText(next); }} onSelectionChange={({ nativeEvent }) => setCaret(nativeEvent.selection.start)}
        className="max-h-36 min-h-11 flex-1 px-3 py-2.5 text-base text-foreground" />
      {onStopAll && <Pressable accessibilityRole="button" accessibilityLabel="Stop all work" testID="group-stop" onPress={onStopAll} className={`${round} bg-muted`}>
        <Icon name="stop" size={20} className="text-foreground" />
      </Pressable>}
      <Pressable accessibilityRole="button" accessibilityLabel="Send" accessibilityState={{ disabled: sending || !text.trim(), busy: sending }} testID="group-send"
        disabled={sending || !text.trim()} onPress={() => { void send(); }} className={`${round} bg-primary`}>
        <Icon name="send" className="text-primary-foreground" />
      </Pressable>
    </View>
  </View>;
}

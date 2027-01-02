import { REACTION_EMOJIS, type Reaction, type ReactionEmoji } from "@ownbot/contracts";
import { createContext, useCallback, useContext, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { Alert, Pressable, View } from "react-native";
import { Text } from "../shared/text";
import { setReaction, type ReactionMap } from "../../lib/chat/reactions";
import { useSession } from "../../lib/session/session";
import { useReader, useVoiceStatus } from "../../lib/voice/use-voice";
import type { ReaderState } from "../../lib/voice/reader";
import { copyText } from "../content/primitives";
import { useSelectText } from "../content/select-text";
import { Button } from "../shared/button";
import { Sheet, SheetItem } from "../shared/form";

const none: readonly Reaction[] = [];
const silent: ReaderState = {};
const notReading = () => silent;
const noSubscription = () => () => {};
/** `select` is the text for Select text: a bot's Markdown as plain text. */
const MenuContext = createContext<{ open: (messageId: string, text: string, select: string) => void; reactions: ReactionMap }>({ open: () => {}, reactions: new Map() });

/** The menu of a long press on a message: copy, select text, read aloud and reactions. */
export function MessageMenuProvider({ threadId, botId, reactions, settled, onReactions, children }: {
  threadId: string; botId: string; reactions: ReactionMap;
  /** The host stores a message while its run ends, so reactions wait for that. */
  settled: boolean;
  onReactions: (messageId: string, reactions: readonly Reaction[]) => void; children: ReactNode;
}) {
  const { request, foreground } = useSession();
  const [target, setTarget] = useState<{ id: string; text: string; select: string }>();
  const open = useCallback((id: string, text: string, select: string) => setTarget({ id, text, select }), []);
  const selection = useSelectText();
  const voice = useVoiceStatus().data?.enabled === true;
  const reader = useReader(botId, threadId);
  const reading = useSyncExternalStore(reader?.subscribe ?? noSubscription, reader?.snapshot ?? notReading);
  const value = useMemo(() => ({ open, reactions }), [open, reactions]);
  const mine = (target && reactions.get(target.id)) ?? none;

  async function react(emoji: ReactionEmoji) {
    if (!target || !foreground) return;
    const on = !mine.some((reaction) => reaction.emoji === emoji && reaction.reacted);
    setTarget(undefined);
    try { onReactions(target.id, await setReaction(request, threadId, target.id, emoji, on, foreground)); }
    catch { if (!foreground.aborted) Alert.alert("Could not save the reaction", "Check your connection and try again."); }
  }

  return <MenuContext.Provider value={value}>
    {children}
    {reading.messageId && <View className="px-4 py-2"><Button label="Stop reading" secondary testID="reader-stop" onPress={() => reader?.stop()} /></View>}
    {reading.error && <Text accessibilityRole="alert" className="px-4 py-2 text-destructive">{reading.error}</Text>}
    <Sheet title="Message" open={!!target} onClose={() => setTarget(undefined)} onDismiss={selection.onDismiss}>
      {settled && reactions.has(target?.id ?? "") && <View accessibilityLabel="Reactions" className="flex-row flex-wrap justify-around px-2 pb-2">
        {REACTION_EMOJIS.map((emoji) => {
          const selected = mine.some((reaction) => reaction.emoji === emoji && reaction.reacted);
          return <Pressable key={emoji} accessibilityRole="button" accessibilityLabel={`React with ${emoji}`} accessibilityState={{ selected }}
            onPress={() => { void react(emoji); }} className={`size-12 items-center justify-center rounded-full active:bg-muted ${selected ? "bg-muted" : ""}`}>
            <Text className="text-2xl">{emoji}</Text>
          </Pressable>;
        })}
      </View>}
      <SheetItem icon="copy" label="Copy text" testID="message-copy" disabled={!target?.text}
        onPress={() => { if (target) copyText(target.text); setTarget(undefined); }} />
      <SheetItem icon="cursorText" label="Select text" testID="message-select" disabled={!target?.select}
        onPress={() => { if (target) selection.select(target.select); setTarget(undefined); }} />
      {voice && reader && <SheetItem icon="speaker" label="Read aloud" testID="message-read" disabled={!target?.text}
        onPress={() => { if (target) reader.read(target.id, target.text); setTarget(undefined); }} />}
    </Sheet>
    {selection.sheet}
  </MenuContext.Provider>;
}

export const useMessageMenu = () => useContext(MenuContext).open;

export function ReactionPills({ messageId }: { messageId: string }) {
  const used = (useContext(MenuContext).reactions.get(messageId) ?? none).filter(({ count }) => count > 0);
  if (!used.length) return null;
  return <View className="flex-row flex-wrap gap-1.5">
    {used.map(({ emoji, count, reacted }) => <View key={emoji} accessible accessibilityLabel={`${emoji} ${count}${reacted ? ", you reacted" : ""}`}
      className={`flex-row items-center gap-1 rounded-full border px-2 py-0.5 ${reacted ? "border-foreground" : "border-border"}`}>
      <Text className="text-sm text-foreground">{emoji} {count}</Text>
    </View>)}
  </View>;
}

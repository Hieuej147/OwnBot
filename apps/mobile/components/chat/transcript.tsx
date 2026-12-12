import { fromThreadMessageLike, type ThreadMessage, type ThreadRuntime } from "@assistant-ui/react-native";
import { stepLabel } from "@ownbot/contracts";
import { memo, useMemo, useSyncExternalStore } from "react";
import { FlatList, StyleSheet, Text, View, type ListRenderItem } from "react-native";
import { useTheme } from "../../lib/appearance/theme";

const sampleMessages = () => Array.from({ length: 500 }, (_, index) => fromThreadMessageLike({
  role: index % 2 ? "assistant" : "user",
  content: `Sample message ${index + 1}. A plain paragraph for measuring chat scrolling.`,
}, `sample-${index}`, { type: "complete", reason: "unknown" })).reverse();

const anchor = { minIndexForVisible: 0, autoscrollToTopThreshold: 80 };
const messageKey = (message: ThreadMessage) => message.id;
const renderMessage: ListRenderItem<ThreadMessage> = ({ item }) => <MessageRow message={item} />;

export const Transcript = memo(function Transcript({ thread, samples }: { thread: ThreadRuntime; samples: boolean }) {
  const messages = useSyncExternalStore(thread.subscribe, () => thread.getState().messages);
  const running = useSyncExternalStore(thread.subscribe, () => thread.getState().isRunning);
  const newest = messages.at(-1);
  const thinking = running && (newest?.role !== "assistant" || !newest.content.some((part) => part.type === "text" && part.text));
  const fixtures = useMemo(() => __DEV__ && samples ? sampleMessages() : [], [samples]);
  const data = useMemo(() => [...messages].reverse().concat(fixtures), [fixtures, messages]);
  return (
    <FlatList style={styles.list} contentContainerStyle={styles.transcript} testID="chat-transcript"
      data={data} renderItem={renderMessage} keyExtractor={messageKey} inverted
      maintainVisibleContentPosition={anchor} keyboardShouldPersistTaps="handled"
      ListHeaderComponent={thinking ? Thinking : undefined} />
  );
});

function Thinking() {
  const theme = useTheme();
  return <Text testID="chat-thinking" accessibilityLiveRegion="polite" style={[styles.thinking, { color: theme.secondary }]}>Thinking…</Text>;
}

const MessageRow = memo(function MessageRow({ message }: { message: ThreadMessage }) {
  const theme = useTheme();
  if (message.role === "system") return null;
  const paragraphs = message.content.flatMap((part) => part.type === "text" && part.text ? [part.text] : []);
  const tools = message.content.filter((part) => part.type === "tool-call");
  if (!paragraphs.length && !tools.length) return null;
  const user = message.role === "user";
  const firstTool = tools[0];
  const label = firstTool && stepLabel(firstTool.toolName, firstTool.args);
  const toolName = label === "Working…" ? firstTool?.toolName.replace(/[_-]+/g, " ") : label;
  return (
    <View testID={`message-${message.id}`} style={[styles.row, user && [styles.bubble, { backgroundColor: theme.muted }]]}>
      {tools.length > 0 && <Text style={[styles.tools, { color: theme.secondary, borderColor: theme.border }]} numberOfLines={1}>
        {tools.length === 1 ? "Tool step" : `${tools.length} tool steps`} · {toolName}
      </Text>}
      {paragraphs.map((text, index) => <Text key={index} selectable style={[styles.message, { color: theme.text }]}>{text}</Text>)}
    </View>
  );
});

const styles = StyleSheet.create({
  list: { flex: 1 },
  transcript: { paddingHorizontal: 16, paddingVertical: 12 },
  row: { paddingVertical: 8, gap: 8 },
  bubble: { alignSelf: "flex-end", maxWidth: "82%", borderRadius: 16, paddingHorizontal: 14, marginVertical: 6 },
  message: { fontSize: 16, lineHeight: 24 },
  tools: { alignSelf: "flex-start", maxWidth: "100%", borderWidth: 1, borderRadius: 9, padding: 8 },
  thinking: { paddingVertical: 8, fontSize: 14 },
});

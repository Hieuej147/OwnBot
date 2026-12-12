import type { ThreadMessage } from "@assistant-ui/react-native";
import { stepLabel } from "@ownbot/contracts";
import { memo } from "react";
import { StyleSheet, Text, View } from "react-native";
import { useTheme } from "../../lib/appearance/theme";

export const MessageRow = memo(function MessageRow({ message }: { message: ThreadMessage }) {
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
  row: { paddingVertical: 8, gap: 8 },
  bubble: { alignSelf: "flex-end", maxWidth: "82%", borderRadius: 16, paddingHorizontal: 14, marginVertical: 6 },
  message: { fontSize: 16, lineHeight: 24 },
  tools: { alignSelf: "flex-start", maxWidth: "100%", borderWidth: 1, borderRadius: 9, padding: 8 },
});

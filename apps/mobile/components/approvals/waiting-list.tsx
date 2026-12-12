import { Pressable, Text, View } from "react-native";
import { useTheme } from "../../lib/appearance/theme";
import { isExpired } from "../../lib/approvals/answers";
import { useApprovalInbox, useExpiryClock } from "../../lib/approvals/queries";
import { Icon } from "../shared/icon";

export function WaitingList({ openChat }: { openChat: (threadId: string) => void }) {
  const theme = useTheme();
  const { data, isError } = useApprovalInbox();
  const items = data ?? [];
  const now = useExpiryClock(items);
  const waiting = items.filter((item) => !isExpired(item, now));
  if (!waiting.length && !isError) return null;

  return <View testID="waiting-list" style={{ gap: 4, marginBottom: 8 }}>
    <Text accessibilityRole="header" style={{ color: theme.text, fontWeight: "600", fontSize: 16 }}>Needs you</Text>
    {waiting.map((item) => <Pressable key={item.interruptId} accessibilityRole="button" accessibilityHint="Opens the chat"
      testID={`waiting-${item.interruptId}`} onPress={() => openChat(item.threadId)}
      style={{ flexDirection: "row", gap: 8, minHeight: 48, alignItems: "center", paddingHorizontal: 10, paddingVertical: 6,
        borderRadius: 8, backgroundColor: theme.muted }}>
      <Icon name={item.kind === "approval_required" ? "lock" : item.kind === "hand_off" ? "user" : "chat"} size={18} color={theme.secondary} />
      <Text numberOfLines={2} style={{ color: theme.text, flex: 1 }}>{item.message}</Text>
      <Icon name="right" size={18} color={theme.secondary} />
    </Pressable>)}
    {isError && <Text accessibilityRole="alert" style={{ color: theme.error }}>Could not check what needs your answer.</Text>}
  </View>;
}

import { Pressable, Text, View } from "react-native";
import { useTheme } from "../../lib/appearance/theme";
import { isExpired } from "../../lib/approvals/answers";
import { useApprovalInbox, useExpiryClock, useSecretRequests } from "../../lib/approvals/queries";
import { Icon } from "../shared/icon";

export function WaitingList({ openChat }: { openChat: (threadId: string) => void }) {
  const theme = useTheme();
  const inbox = useApprovalInbox();
  const vault = useSecretRequests();
  const isError = inbox.isError || vault.isError;
  const items = inbox.data ?? [];
  const now = useExpiryClock(items);
  const waiting = items.filter((item) => !isExpired(item, now));
  const requests = [
    ...waiting.map(({ interruptId, threadId, kind, message }) => ({ id: interruptId, threadId, message,
      icon: kind === "approval_required" ? "lock" : kind === "hand_off" ? "user" : "chat" } as const)),
    ...(vault.data ?? []).map(({ id, threadId, botName, label }) => ({ id, threadId, message: `${botName} requests ${label}`, icon: "lock" } as const)),
  ];
  if (!requests.length && !isError) return null;

  return <View testID="waiting-list" style={{ gap: 4, marginBottom: 8 }}>
    <Text accessibilityRole="header" style={{ color: theme.text, fontWeight: "600", fontSize: 16 }}>Needs you</Text>
    {requests.map((item) => <Pressable key={item.id} accessibilityRole="button" accessibilityHint="Opens the chat"
      testID={`waiting-${item.id}`} onPress={() => openChat(item.threadId)}
      style={{ flexDirection: "row", gap: 8, minHeight: 48, alignItems: "center", paddingHorizontal: 10, paddingVertical: 6,
        borderRadius: 8, backgroundColor: theme.muted }}>
      <Icon name={item.icon} size={18} color={theme.secondary} />
      <Text numberOfLines={2} style={{ color: theme.text, flex: 1 }}>{item.message}</Text>
      <Icon name="right" size={18} color={theme.secondary} />
    </Pressable>)}
    {isError && <Text accessibilityRole="alert" style={{ color: theme.error }}>Could not check what needs your answer.</Text>}
  </View>;
}

import { Pressable, Text, View } from "react-native";
import { isExpired } from "../../lib/approvals/answers";
import { useApprovalInbox, useExpiryClock, useSecretRequests } from "../../lib/approvals/queries";
import { Icon } from "../shared/icon";

export function WaitingList({ openChat }: { openChat: (threadId: string) => void }) {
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

  return <View testID="waiting-list" className="mb-2 gap-1">
    <Text accessibilityRole="header" className="text-base font-semibold text-foreground">Needs you</Text>
    {requests.map((item) => <Pressable key={item.id} accessibilityRole="button" accessibilityHint="Opens the chat"
      testID={`waiting-${item.id}`} onPress={() => openChat(item.threadId)}
      className="min-h-12 flex-row items-center gap-2 rounded-lg bg-muted px-2.5 py-1.5 active:opacity-80">
      <Icon name={item.icon} size={18} className="text-muted-foreground" />
      <Text numberOfLines={2} className="flex-1 text-foreground">{item.message}</Text>
      <Icon name="right" size={18} className="text-muted-foreground" />
    </Pressable>)}
    {isError && <Text accessibilityRole="alert" className="text-destructive">Could not check what needs your answer.</Text>}
  </View>;
}

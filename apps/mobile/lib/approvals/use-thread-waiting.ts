import { useAgUiInterrupts } from "@assistant-ui/react-ag-ui";
import { isExpired } from "./answers";
import { useApprovalInbox, useExpiryClock, useSecretRequests } from "./queries";

/** What one chat waits for, from its own run and from the host's list. */
export function useThreadWaiting(threadId: string) {
  const interrupts = useAgUiInterrupts();
  const inbox = useApprovalInbox();
  const vault = useSecretRequests();
  const items = inbox.data?.filter((item) => item.threadId === threadId) ?? [];
  const secrets = vault.data?.filter((item) => item.threadId === threadId) ?? [];
  const now = useExpiryClock([...items, ...interrupts]);
  const awaiting = [...items, ...interrupts].some((entry) => !isExpired(entry, now)) || secrets.length > 0;
  return { awaiting, pending: { items, interrupts, secrets, now, unavailable: inbox.isError || vault.isError } };
}

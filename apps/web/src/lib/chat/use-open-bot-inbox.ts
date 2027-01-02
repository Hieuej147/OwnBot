import { useMutation, useQueryClient } from "@tanstack/react-query";
import { queryKeys } from "@ownbot/client-core";
import { useNavigate } from "react-router-dom";
import { openBotInbox } from "../../api/threads";
import { chatPath } from "../../app/routes";
import { refreshChatList } from "../threads/chat-list-sync";

export function useOpenBotInbox(botId: string) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const inbox = useMutation({
    mutationFn: () => openBotInbox(botId),
    onSuccess: () => {
      void refreshChatList(queryClient);
      void queryClient.invalidateQueries({ queryKey: queryKeys.botChats(botId) });
    },
  });
  return {
    isPending: inbox.isPending,
    isError: inbox.isError,
    // A per-call callback is dropped when its chat or profile unmounts.
    open: () => inbox.mutate(undefined, { onSuccess: (thread) => { void navigate(chatPath(thread.id)); } }),
  };
}

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { queryKeys } from "@ownbot/client-core";
import { useNavigate } from "react-router-dom";
import { openBotInbox } from "../../api/threads";
import { chatPath } from "../../app/routes";

export function useOpenBotInbox(botId: string) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const inbox = useMutation({
    mutationFn: () => openBotInbox(botId),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: queryKeys.chatList }); },
  });
  return {
    isPending: inbox.isPending,
    isError: inbox.isError,
    // A per-call callback is dropped when its chat or profile unmounts.
    open: () => inbox.mutate(undefined, { onSuccess: (thread) => { void navigate(chatPath(thread.id)); } }),
  };
}

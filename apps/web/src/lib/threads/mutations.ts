import { useMutation, useQueryClient } from "@tanstack/react-query";
import { queryKeys } from "@ownbot/client-core";
import type { ThreadHistoryResponse } from "@ownbot/contracts";
import { clearThreadContext, compactThreadContext, deleteThread, renameThread } from "../../api/threads";
import { ApiError } from "../../api/client";
import { applyThreadContextReset } from "./history";
import { botChatsForThread, refreshChatList } from "./chat-list-sync";

export function useClearThreadContext() {
  const client = useQueryClient();
  const mutation = useMutation({
    mutationFn: clearThreadContext,
    onSuccess: (reset, id) => applyThreadContextReset(client, id, reset),
  });
  const error = mutation.error instanceof ApiError && mutation.error.status === 409
    ? "Wait until the chat is idle, then try again."
    : mutation.isError ? "Could not clear the chat context." : null;
  return { mutation, error };
}

export function useCompactThreadContext() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: compactThreadContext,
    onSuccess: (activeRun, id) => {
      const key = queryKeys.threadMessages(id);
      // Attach to the admitted run even when a fast native command finishes before the next poll.
      void client.cancelQueries({ queryKey: key }, { revert: false }).then(() => {
        client.setQueryData<ThreadHistoryResponse>(key, (history) => history && ({ ...history, activeRun }));
      });
    },
  });
}

/** Renames one chat; the sidebar list and the chat record are refreshed. */
export function useRenameChat() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, title }: { id: string; title: string }) => renameThread(id, title),
    onSuccess: (thread) => {
      queryClient.setQueryData(queryKeys.chat(thread.id), thread);
      void queryClient.invalidateQueries({ queryKey: queryKeys.botChats(thread.botId) });
      void refreshChatList(queryClient);
    },
  });
}

/** Deletes (archives) one chat; it leaves the sidebar and its bot's latest message may change. */
export function useDeleteChat() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => deleteThread(id),
    onSuccess: (_result, id) => {
      const botChats = botChatsForThread(queryClient, id);
      queryClient.removeQueries({ queryKey: queryKeys.chat(id) });
      void queryClient.invalidateQueries({ queryKey: botChats });
      void refreshChatList(queryClient);
      void queryClient.invalidateQueries({ queryKey: queryKeys.bots });
    },
  });
}

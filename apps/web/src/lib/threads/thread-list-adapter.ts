import type { RemoteThreadListAdapter, RemoteThreadMetadata } from "@assistant-ui/core";
import { createAssistantStream } from "assistant-stream";
import { createThread, deleteThread, getThread, listThreads, renameThread, type Thread } from "../../api/threads.js";
import { ApiError } from "../../api/client.js";
import { deriveThreadTitle } from "./thread-title.js";

function toMetadata(thread: Thread): RemoteThreadMetadata {
  return {
    status: "regular",
    remoteId: thread.id,
    title: thread.title ?? undefined,
    lastMessageAt: new Date(thread.updatedAt),
  };
}

/**
 * The thread list of ONE bot. useRemoteThreadListRuntime's list() takes no filter, so the
 * bot is fixed here: one adapter per bot, and the workspace is remounted when the bot
 * changes. A chat started through initialize() is created under this bot, and a thread
 * of another bot cannot be listed, fetched or created through it.
 */
export function createThreadListAdapter(
  botId: string,
  options: {
    /** Called after a chat was deleted on the server (the bot's latest chat may have changed). */
    onDeleted?: () => void;
  } = {},
): RemoteThreadListAdapter {
  return {
    async list() {
      return { threads: (await listThreads(botId)).map(toMetadata) };
    },

    // The runtime calls this with its local id on the first message of a new chat; the
    // server mints the real id.
    async initialize() {
      return { remoteId: (await createThread(botId)).id };
    },

    // A thread of another bot is refused: this adapter serves one bot only.
    async fetch(threadId) {
      const thread = await getThread(threadId).catch((error: unknown) => {
        if (error instanceof ApiError && error.status === 404) return undefined;
        throw error;
      });
      if (thread?.botId !== botId) throw new Error(`Thread ${threadId} was not found for this bot`);
      return toMetadata(thread);
    },

    async rename(remoteId, newTitle) {
      await renameThread(remoteId, newTitle);
    },

    // Deleting archives on the server, so archiving and deleting are the same request.
    // The UI offers delete only.
    async archive(remoteId) {
      await deleteThread(remoteId);
      options.onDeleted?.();
    },
    async delete(remoteId) {
      await deleteThread(remoteId);
      options.onDeleted?.();
    },

    async unarchive() {
      throw new Error("Restoring a deleted chat is not supported");
    },

    // The runtime only shows the streamed title; it does not store it (title-generation.ts in
    // @assistant-ui/core). The server stores the title itself, from the first user message, and
    // may replace it with a generated one after the first run; a PATCH here would mark it as the
    // user's. So this only streams the same first-message title, for the chat to show at once.
    async generateTitle(_remoteId, messages) {
      const title = deriveThreadTitle(messages);
      return createAssistantStream((controller) => {
        if (title) controller.appendText(title);
      });
    },
  };
}

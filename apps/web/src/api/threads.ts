import {
  A2uiActionResponseSchema,
  ClearThreadContextResponseSchema,
  CompactThreadResponseSchema,
  ThreadsResponseSchema,
  ThreadResponseSchema,
  ThreadPageSchema,
  ThreadIdSchema,
  ThreadReadPositionSchema,
  ThreadReadStateBodySchema,
  ThreadSurfaceBodySchema,
  ThreadTaskReportPageSchema,
  type A2uiActionRequest,
  type ThreadHistoryMessage,
  type ThreadPage,
  type ThreadHistoryResponse,
  type ThreadRecord,
  type ThreadReadStateBody,
} from "@ownbot/contracts";
import { apiFetch, apiJson } from "./client.js";
import { InvalidThreadHistoryResponseError, loadHistoryTaskReports, parseThreadHistoryResponse, queryKeys, threadMessagesPath, threadReplayPath } from "@ownbot/client-core";

export type Thread = Pick<ThreadRecord, "id" | "botId" | "title" | "createdAt" | "updatedAt" | "unread">;

export type ThreadMessageRow = ThreadHistoryMessage;
export type ThreadMessagesResponse = ThreadHistoryResponse;

const JSON_HEADERS = { "content-type": "application/json" };

export async function updateReadState(id: string, action: ThreadReadStateBody) {
  return ThreadReadPositionSchema.parse(await apiJson<unknown>(`/api/threads/${ThreadIdSchema.parse(id)}/read-state`, {
    method: "POST", headers: JSON_HEADERS, body: JSON.stringify(ThreadReadStateBodySchema.parse(action)),
  }));
}

/** Non-archived threads of one bot, most recently active first. */
export async function listThreads(botId: string): Promise<Thread[]> {
  return ThreadsResponseSchema.parse(await apiJson<unknown>(`/api/bots/${botId}/threads`)).threads;
}

/** One page of the user's chats across every bot, most recently active first; `cursor` continues a page. */
export async function listChats(cursor?: string, changedSince?: string, signal?: AbortSignal): Promise<ThreadPage> {
  const query = new URLSearchParams();
  if (cursor) query.set("cursor", cursor);
  if (changedSince) query.set("changedSince", changedSince);
  return ThreadPageSchema.parse(await apiJson<unknown>(`/api/threads${query.size ? `?${query}` : ""}`, { signal }));
}

/** One of the user's chats, with its bot. */
export async function getThread(id: string): Promise<Thread> {
  return ThreadResponseSchema.parse(await apiJson<unknown>(`/api/threads/${encodeURIComponent(id)}`)).thread;
}

/** Messages (with their tree), the active branch head and the reactions of one thread. */
export async function listThreadMessages(threadId: string): Promise<ThreadMessagesResponse> {
  const history = parseThreadHistoryResponse(await apiJson<unknown>(threadMessagesPath(threadId)));
  return loadHistoryTaskReports(history, threadId, "current", loadTaskReportPage);
}

async function loadTaskReportPage(path: string) {
  return ThreadTaskReportPageSchema.parse(await apiJson<unknown>(path));
}

export async function getThreadSurface(threadId: string, surfaceId: string, signal: AbortSignal) {
  const body = await apiJson<unknown>(`/api/threads/${encodeURIComponent(threadId)}/surfaces/${encodeURIComponent(surfaceId)}`, { signal });
  return ThreadSurfaceBodySchema.parse(body);
}

export async function submitThreadSurfaceAction(threadId: string, surfaceId: string, action: A2uiActionRequest) {
  const path = `/api/threads/${encodeURIComponent(threadId)}/surfaces/${encodeURIComponent(surfaceId)}/actions`;
  const body = await apiJson<unknown>(path, { method: "POST", headers: JSON_HEADERS, body: JSON.stringify(action) });
  return A2uiActionResponseSchema.parse(body);
}

export async function listEarlierThreadMessages(threadId: string, messageId?: string): Promise<ThreadMessagesResponse> {
  const query = new URLSearchParams({ scope: "earlier" });
  if (messageId) query.set("messageId", messageId);
  const history = parseThreadHistoryResponse(await apiJson<unknown>(`/api/threads/${encodeURIComponent(threadId)}/messages?${query}`));
  return loadHistoryTaskReports(history, threadId, "earlier", loadTaskReportPage);
}

/**
 * The cache entry that the chat history and the reactions share. The query function must not take
 * the abort signal: when the last observer leaves, TanStack Query cancels a request that uses it,
 * and a history load joined to that request would reject.
 */
export function threadMessagesQuery(threadId: string) {
  return {
    queryKey: queryKeys.threadMessages(threadId),
    queryFn: () => listThreadMessages(threadId),
    staleTime: 30_000,
  };
}

export async function createThread(botId: string): Promise<Thread> {
  const init = { method: "POST", headers: JSON_HEADERS, body: "{}" };
  return ThreadResponseSchema.parse(await apiJson<unknown>(`/api/bots/${botId}/threads`, init)).thread;
}

export async function openBotInbox(botId: string): Promise<Thread> {
  return ThreadResponseSchema.parse(await apiJson<unknown>(`/api/bots/${encodeURIComponent(botId)}/threads/inbox`, { method: "POST" })).thread;
}

export async function renameThread(id: string, title: string): Promise<Thread> {
  const init = { method: "PATCH", headers: JSON_HEADERS, body: JSON.stringify({ title }) };
  return ThreadResponseSchema.parse(await apiJson<unknown>(`/api/threads/${id}`, init)).thread;
}

export async function clearThreadContext(id: string) {
  const result = await apiJson<unknown>(`/api/threads/${encodeURIComponent(id)}/clear-context`, { method: "POST" });
  return ClearThreadContextResponseSchema.parse(result);
}

export async function compactThreadContext(id: string) {
  const result = await apiJson<unknown>(`/api/threads/${encodeURIComponent(id)}/compact`, { method: "POST" });
  return CompactThreadResponseSchema.parse(result);
}

/** The server archives the thread: it leaves the list but its history is kept. */
export async function deleteThread(id: string): Promise<void> {
  const response = await apiFetch(`/api/threads/${id}`, { method: "DELETE" });
  if (!response.ok) throw new Error(`DELETE /api/threads/${id} failed: ${response.status}`);
}

/** History transport shared with the resumable runtime; the fetch injection is retained for tests. */
export async function loadHistory(threadId: string, fetch: typeof globalThis.fetch = apiFetch): Promise<ThreadMessagesResponse> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const res = await fetch(threadMessagesPath(threadId));
      if (res.status === 404) return { messages: [], headId: null };
      if (!res.ok) {
        throw new Error(`Failed to load history: ${res.status} ${res.statusText}`);
      }
      try {
        const history = parseThreadHistoryResponse(await res.json());
        return loadHistoryTaskReports(history, threadId, "current", async (path) => {
          const page = await fetch(path);
          if (!page.ok) throw new Error(`Failed to load task reports: ${page.status} ${page.statusText}`);
          return ThreadTaskReportPageSchema.parse(await page.json());
        });
      } catch (error) {
        if (!(error instanceof InvalidThreadHistoryResponseError) || attempt === 1) throw error;
      }
    }
    throw new Error("Thread history validation retry ended unexpectedly.");
}

export function resumeHistory(threadId: string, startSeq: number, runId: string, signal: AbortSignal, fetch: typeof globalThis.fetch = apiFetch): Promise<Response> {
  return fetch(threadReplayPath(threadId, startSeq, runId), { signal });
}

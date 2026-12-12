import { ExportedMessageRepository } from "@assistant-ui/core";
import { StopRunResponseSchema, ThreadHistoryResponseSchema, type ThreadHistoryResponse } from "@ownbot/contracts";
import { toThreadMessages } from "./history-messages.ts";

export class InvalidThreadHistoryResponseError extends Error {
  constructor(readonly issues: readonly { path: readonly PropertyKey[]; message: string }[]) {
    const details = issues
      .map((issue) => `${issue.path.length > 0 ? issue.path.join(".") : "response"}: ${issue.message}`)
      .join("; ");
    super(`Invalid thread history response: ${details}`);
    this.name = "InvalidThreadHistoryResponseError";
  }
}

export function parseThreadHistoryResponse(value: unknown): ThreadHistoryResponse {
  const parsed = ThreadHistoryResponseSchema.safeParse(value);
  if (!parsed.success) throw new InvalidThreadHistoryResponseError(parsed.error.issues);
  return parsed.data;
}

export function historyRepository(data: ThreadHistoryResponse): ExportedMessageRepository {
  const { messages, headId } = toThreadMessages(data.messages, data.headId);
  return ExportedMessageRepository.fromBranchableArray(messages, { headId });
}

export function agentRunPath(botId: string): string {
  return `/api/agents/${botId}/runs`;
}

export function threadMessagesPath(threadId: string): string {
  return `/api/threads/${threadId}/messages`;
}

export function threadReplayPath(threadId: string, startSeq: number, runId: string): string {
  return `/api/threads/${threadId}/events?after=${startSeq - 1}&runId=${encodeURIComponent(runId)}`;
}

export async function requestStopRun(
  threadId: string,
  runId: string,
  send: (path: string, init: { method: "POST" }) => Promise<Pick<Response, "ok" | "status" | "json">>,
): Promise<void> {
  const path = `/api/threads/${threadId}/runs/${runId}/stop`;
  const response = await send(path, { method: "POST" });
  if (response.status === 409) return;
  if (!response.ok) throw new Error(`POST ${path} failed: ${response.status}`);
  StopRunResponseSchema.parse(await response.json());
}

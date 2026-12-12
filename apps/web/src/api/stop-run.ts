import { apiFetch } from "./client.js";
import { StopRunResponseSchema } from "@ownbot/contracts";

export async function stopRun(
  threadId: string,
  runId: string,
  fetch: typeof globalThis.fetch = apiFetch,
): Promise<void> {
  const response = await fetch(`/api/threads/${threadId}/runs/${runId}/stop`, { method: "POST" });
  if (response.status === 409) return;
  if (!response.ok) throw new Error(`POST /api/threads/${threadId}/runs/${runId}/stop failed: ${response.status}`);
  StopRunResponseSchema.parse(await response.json());
}

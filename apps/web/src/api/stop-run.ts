import { apiFetch } from "./client.js";
import { requestStopRun } from "@ownbot/client-core";

export async function stopRun(
  threadId: string,
  runId: string,
  fetch: typeof globalThis.fetch = apiFetch,
): Promise<void> {
  await requestStopRun(threadId, runId, fetch);
}

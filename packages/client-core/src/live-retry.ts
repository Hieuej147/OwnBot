import { PROVIDER_RETRY_EVENT, ProviderRetrySchema, type ProviderRetry } from "@ownbot/contracts";

const retries = new Map<string, { runId: string; label: string }>();
const listeners = new Set<() => void>();

export function subscribeProviderRetry(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function providerRetryLabel(threadId: string | undefined): string | undefined {
  return threadId === undefined ? undefined : retries.get(threadId)?.label;
}

export function clearProviderRetry(threadId: string, runId: string): void {
  if (retries.get(threadId)?.runId !== runId) return;
  retries.delete(threadId);
  for (const listener of listeners) listener();
}

function retryLabel({ attempt }: ProviderRetry): string {
  return attempt === undefined ? "Reconnecting to the provider…" : `Reconnecting to the provider… (attempt ${attempt})`;
}

/** Fold frames from one run's live or replay stream into its temporary status. */
export function providerRetryChange(event: {
  type: string; name?: unknown; value?: unknown;
}): string | null | undefined {
  if (event.type === "CUSTOM" && event.name === PROVIDER_RETRY_EVENT) {
    const retry = ProviderRetrySchema.safeParse(event.value);
    if (retry.success) return retryLabel(retry.data);
  } else if (event.type.startsWith("TEXT_MESSAGE_") || event.type.startsWith("REASONING_") ||
    event.type.startsWith("TOOL_CALL_") || event.type === "RUN_ERROR" || event.type === "RUN_FINISHED") {
    return null;
  }
}

export function noteProviderRetryFrame(threadId: string, runId: string, event: Parameters<typeof providerRetryChange>[0]): void {
  const label = providerRetryChange(event);
  if (label === null) {
    clearProviderRetry(threadId, runId);
  } else if (label !== undefined && (retries.get(threadId)?.runId !== runId || retries.get(threadId)?.label !== label)) {
    retries.set(threadId, { runId, label });
    for (const listener of listeners) listener();
  }
}

const activeRuns = new Map<string, string>();
const listeners = new Set<() => void>();

export function subscribeActiveRuns(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function setActiveRun(threadId: string, runId: string): void {
  if (activeRuns.get(threadId) === runId) return;
  activeRuns.set(threadId, runId);
  for (const listener of listeners) listener();
}

export function clearActiveRun(threadId: string, runId: string): void {
  if (activeRuns.get(threadId) !== runId) return;
  activeRuns.delete(threadId);
  for (const listener of listeners) listener();
}

export function getActiveRun(threadId: string): string | undefined {
  return activeRuns.get(threadId);
}

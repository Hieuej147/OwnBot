export const RUN_DONE_MS = 1_600;

export type RunCompletion = { runId: string; playing: boolean };
const completions = new Map<string, { view: RunCompletion; timeout: ReturnType<typeof setTimeout>; attached: boolean }>();
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((listener) => listener());

export function subscribeRunCompletion(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getRunCompletion(threadId: string | undefined): RunCompletion | undefined {
  return threadId === undefined ? undefined : completions.get(threadId)?.view;
}

export function clearRunCompletion(threadId: string): void {
  const previous = completions.get(threadId);
  if (!previous) return;
  clearTimeout(previous.timeout);
  completions.delete(threadId);
  notify();
}

export function releaseRunCompletion(threadId: string, runId: string): void {
  const completion = completions.get(threadId);
  if (completion?.view.runId !== runId) return;
  completion.attached = false;
  if (!completion.view.playing) clearRunCompletion(threadId);
}

/** Only a successful terminal frame from the attached stream starts the one-shot. */
export function noteRunCompletionFrame(threadId: string, runId: string, event: {
  type: string; outcome?: unknown;
}): void {
  if (event.type !== "RUN_FINISHED") return;
  const outcome = event.outcome;
  if (outcome !== undefined && !(outcome && typeof outcome === "object" && "type" in outcome && outcome.type === "success")) return;
  const previous = completions.get(threadId);
  if (previous?.view.runId === runId) return;
  if (previous) clearTimeout(previous.timeout);
  const timeout = setTimeout(() => {
    const completion = completions.get(threadId);
    if (completion?.view.runId !== runId) return;
    if (completion.attached) {
      // The runtime may still be applying history after the server has finished.
      completion.view = { runId, playing: false };
      notify();
    } else clearRunCompletion(threadId);
  }, RUN_DONE_MS);
  completions.set(threadId, { view: { runId, playing: true }, timeout, attached: true });
  notify();
}

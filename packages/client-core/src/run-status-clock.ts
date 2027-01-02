import type { ThreadHistoryActiveRun } from "@ownbot/contracts";

const quietAfterMs = 1500;

/** When the host started the run this chat shows, if its history knows that run. */
export function activeRunStartedAt(activeRun: ThreadHistoryActiveRun | null | undefined, liveRunId: string | undefined) {
  if (!activeRun?.startedAt || (liveRunId !== undefined && liveRunId !== activeRun.runId)) return;
  return Date.parse(activeRun.startedAt);
}

/** A run's start on the host as this device counts it: a host clock ahead of the device starts at now. */
export function hostRunStart(serverStartedAt: number) {
  return Math.min(serverStartedAt, Date.now());
}

export function createRunStatusClock() {
  let threadKey: string | undefined;
  let text = "";
  let snapshot: { startedAt?: number; streaming: boolean } = { streaming: false };
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Set<() => void>();
  function publish(next: typeof snapshot) {
    snapshot = next;
    for (const listener of listeners) listener();
  }
  /**
   * `serverStartedAt` is the run's start on the host, so a chat shown again keeps its count. A run
   * the history does not know yet counts from now, then moves back to the host's earlier start. A
   * host clock ahead of this device starts the count at zero and never moves it forward.
   */
  function update(running: boolean, key: string | undefined, nextText: string, serverStartedAt?: number) {
    const newRun = threadKey !== key || running !== (snapshot.startedAt !== undefined);
    const hostStart = running && serverStartedAt !== undefined ? hostRunStart(serverStartedAt) : undefined;
    const adoptStart = !newRun && hostStart !== undefined && snapshot.startedAt !== undefined && hostStart < snapshot.startedAt;
    if (!newRun && !adoptStart && nextText === text) return;
    threadKey = key;
    text = nextText;
    clearTimeout(timeout);
    if (!running) {
      publish({ streaming: false });
      return;
    }
    const startedAt = hostStart ?? (newRun ? Date.now() : snapshot.startedAt);
    publish({ startedAt, streaming: !!text });
    if (text) timeout = setTimeout(() => publish({ startedAt, streaming: false }), quietAfterMs);
  }
  return {
    update,
    reset: () => update(false, undefined, ""),
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

/** An external store for the timer alone, aligned with the start of the run. */
export function createRunElapsed(startedAt: number) {
  const elapsedMs = () => Math.max(0, Date.now() - startedAt);
  return {
    getSnapshot: () => `${Math.floor(elapsedMs() / 1000)}s`,
    subscribe(listener: () => void) {
      let timer: ReturnType<typeof setTimeout>;
      function schedule() {
        timer = setTimeout(() => { listener(); schedule(); }, 1000 - elapsedMs() % 1000);
      }
      schedule();
      return () => clearTimeout(timer);
    },
  };
}

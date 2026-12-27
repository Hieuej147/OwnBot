const quietAfterMs = 1500;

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
  function update(running: boolean, key: string | undefined, nextText: string) {
    const newRun = threadKey !== key || running !== (snapshot.startedAt !== undefined);
    if (!newRun && nextText === text) return;
    threadKey = key;
    text = nextText;
    clearTimeout(timeout);
    if (!running) {
      publish({ streaming: false });
      return;
    }
    const startedAt = newRun ? Date.now() : snapshot.startedAt;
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

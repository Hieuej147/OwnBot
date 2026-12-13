interface ThreadSyncOptions {
  signal: AbortSignal;
  busy: () => boolean;
  inspectWhileBusy?: boolean;
  load: () => Promise<void>;
  onLoadError: (error: unknown) => void;
}

/** Coalesce invalidations, retry dropped streams, and own all foreground timers. */
export function startThreadSync({ signal, busy, inspectWhileBusy, load, onLoadError }: ThreadSyncOptions) {
  let pending = false;
  let changedWhileBusy = false;
  let loading = false;
  let historyRetry: ReturnType<typeof setTimeout> | undefined;
  let historyDelay = 1_000;

  function drain() {
    if (!pending || loading || (busy() && !changedWhileBusy) || signal.aborted || historyRetry !== undefined) return;
    pending = false;
    changedWhileBusy = false;
    loading = true;
    void load().then(() => { historyDelay = 1_000; }).catch((error: unknown) => {
      if (signal.aborted) return;
      if (busy()) { pending = true; return; }
      onLoadError(error);
      retryHistory();
    }).finally(() => {
      loading = false;
      drain();
    });
  }

  function refresh() {
    pending = true;
    drain();
  }

  function retryHistory() {
    if (signal.aborted || historyRetry !== undefined) return;
    historyRetry = setTimeout(() => {
      historyRetry = undefined;
      refresh();
    }, historyDelay);
    historyDelay = Math.min(historyDelay * 2, 30_000);
  }

  function settled(terminal: boolean) {
    if (terminal) {
      historyDelay = 1_000;
      refresh();
    } else retryHistory();
  }

  function changed() {
    changedWhileBusy = !!inspectWhileBusy;
    historyDelay = 1_000;
    clearTimeout(historyRetry);
    historyRetry = undefined;
    refresh();
  }

  signal.addEventListener("abort", () => clearTimeout(historyRetry), { once: true });
  return { refresh, changed, settled };
}

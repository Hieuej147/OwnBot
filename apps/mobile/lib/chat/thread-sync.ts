import { SAFETY_POLL_MS } from "../api/changes";

interface ThreadSyncOptions {
  signal: AbortSignal;
  busy: () => boolean;
  load: () => Promise<void>;
  watch: (changed: () => void) => Promise<void>;
  onLoadError: (error: unknown) => void;
}

/** Coalesce invalidations, retry dropped streams, and own all foreground timers. */
export function startThreadSync({ signal, busy, load, watch, onLoadError }: ThreadSyncOptions) {
  let pending = false;
  let loading = false;
  let historyRetry: ReturnType<typeof setTimeout> | undefined;
  let feedRetry: ReturnType<typeof setTimeout> | undefined;
  let historyDelay = 1_000;
  let feedDelay = 1_000;

  function drain() {
    if (!pending || loading || busy() || signal.aborted || historyRetry !== undefined) return;
    pending = false;
    loading = true;
    void load().catch((error: unknown) => {
      if (signal.aborted) return;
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

  async function listen() {
    try {
      await watch(() => {
        // The host is reachable again, so a pending history retry has nothing left to wait for.
        feedDelay = historyDelay = 1_000;
        clearTimeout(historyRetry);
        historyRetry = undefined;
        refresh();
      });
    } catch {
      // The feed carries hints. History and run replay remain authoritative.
    }
    if (signal.aborted) return;
    feedRetry = setTimeout(() => { void listen(); }, feedDelay);
    feedDelay = Math.min(feedDelay * 2, 30_000);
  }

  const poll = setInterval(refresh, SAFETY_POLL_MS);
  signal.addEventListener("abort", () => {
    clearInterval(poll);
    clearTimeout(historyRetry);
    clearTimeout(feedRetry);
  }, { once: true });
  refresh();
  void listen();
  return { refresh, settled };
}

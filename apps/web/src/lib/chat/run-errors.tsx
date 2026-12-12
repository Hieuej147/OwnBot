import { createContext, useContext, useSyncExternalStore, type ReactNode } from "react";
import { describeRunError, type RunErrorDescription } from "@ownbot/client-core";

/**
 * The last failed run of each chat of a workspace. The runtime reports a failure from inside the
 * per-thread runtime hook, which is not under the chat's React tree, so the two meet here.
 */
export interface RunErrorStore {
  report: (threadKey: string, error: Error, runId?: string) => void;
  clear: (threadKey: string, runId?: string) => void;
  get: (threadKey: string) => RunErrorDescription | undefined;
  subscribe: (listener: () => void) => () => void;
}

export function createRunErrorStore(): RunErrorStore {
  const errors = new Map<string, { description: RunErrorDescription; runId?: string }>();
  const reportedRuns = new Map<string, string>();
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach((listener) => listener());
  return {
    report(threadKey, error, runId) {
      if ("code" in error && error.code === "cancelled") return;
      // History polling can return the same failure after the person has dismissed it.
      if (runId !== undefined) {
        if (reportedRuns.get(threadKey) === runId) return;
        reportedRuns.set(threadKey, runId);
      }
      errors.set(threadKey, { description: describeRunError(error.message), runId });
      notify();
    },
    clear(threadKey, runId) {
      if (runId !== undefined && errors.get(threadKey)?.runId !== runId) return;
      if (errors.delete(threadKey)) notify();
    },
    get: (threadKey) => errors.get(threadKey)?.description,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

const RunErrorContext = createContext<RunErrorStore | null>(null);

export function RunErrorProvider({ store, children }: { store: RunErrorStore; children: ReactNode }) {
  return <RunErrorContext.Provider value={store}>{children}</RunErrorContext.Provider>;
}

export function useRunErrorStore(): RunErrorStore {
  const store = useContext(RunErrorContext);
  if (!store) throw new Error("useRunErrorStore must be used inside RunErrorProvider");
  return store;
}

/** The last failed run of the chat `threadKey`, or undefined once it was dismissed or a new run began. */
export function useRunError(threadKey: string): RunErrorDescription | undefined {
  const store = useRunErrorStore();
  return useSyncExternalStore(store.subscribe, () => store.get(threadKey));
}

export function createViewport() {
  let near = new Set<string>();
  const listeners = new Map<string, Set<() => void>>();
  return {
    isNear: (id: string) => near.has(id),
    subscribe(id: string, listener: () => void) {
      const callbacks = listeners.get(id) ?? new Set();
      listeners.set(id, callbacks);
      callbacks.add(listener);
      return () => {
        callbacks.delete(listener);
        if (!callbacks.size) listeners.delete(id);
      };
    },
    update(ids: string[]) {
      const previous = near;
      near = new Set(ids);
      for (const [id, callbacks] of listeners) {
        if (previous.has(id) !== near.has(id)) for (const callback of callbacks) callback();
      }
    },
  };
}
export type TranscriptViewport = ReturnType<typeof createViewport>;

import { useEffect, useSyncExternalStore } from "react";

const KEPT_PAGES = 3;
let recent: readonly string[] = [];
const listeners = new Set<() => void>();

function update(next: readonly string[]) {
  recent = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Keeps the last pages seen loaded, so scrolling away does not reset a calculator or a game. */
export function useRecentPage(id: string, near: boolean): boolean {
  useEffect(() => {
    if (near && recent[0] !== id) update([id, ...recent.filter((entry) => entry !== id)].slice(0, KEPT_PAGES));
  }, [id, near]);
  useEffect(() => () => update(recent.filter((entry) => entry !== id)), [id]);
  return useSyncExternalStore(subscribe, () => recent.includes(id));
}

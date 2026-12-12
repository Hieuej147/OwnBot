import { useCallback, useEffect, useState } from "react";

/**
 * The chat tabs of each bot on this device, in tab order. A bot's main chat (its default thread)
 * is always first and is not stored. Closing a tab only hides it: the chat stays in the bot's chat
 * menu. Storage can be missing or throw (private windows, blocked site data); tabs then last for
 * the page only.
 */
const STORAGE_KEY = "ownbot:thread-tabs:v1";
type TabsByBot = Record<string, string[]>;

function storage(): Storage | null {
  try { return globalThis.localStorage ?? null; } catch { return null; }
}

export function readTabs(store: Storage | null = storage()): TabsByBot {
  try {
    const parsed: unknown = JSON.parse(store?.getItem(STORAGE_KEY) ?? "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const tabs: TabsByBot = {};
    for (const [botId, ids] of Object.entries(parsed)) {
      if (Array.isArray(ids)) tabs[botId] = [...new Set(ids.filter((id): id is string => typeof id === "string" && id.length > 0))];
    }
    return tabs;
  } catch {
    return {};
  }
}

function writeTabs(tabs: TabsByBot, store: Storage | null = storage()): void {
  try { store?.setItem(STORAGE_KEY, JSON.stringify(tabs)); } catch { /* the tabs last for this page only */ }
}

/** The tabs with `id` added at the end, unless it already has one. */
export function withTab(tabs: readonly string[], id: string): string[] {
  return tabs.includes(id) ? [...tabs] : [...tabs, id];
}

/** The tabs without `id`, and the tab that shows in its place when it was the open one: the next, else the one before. */
export function withoutTab(tabs: readonly string[], id: string): { tabs: string[]; next: string | undefined } {
  const index = tabs.indexOf(id);
  const rest = tabs.filter((tab) => tab !== id);
  return { tabs: rest, next: index < 0 ? undefined : rest[index] ?? rest[index - 1] };
}

/**
 * The tabs to show: the stored ones whose chat still exists (a chat archived or deleted, also on
 * another device, loses its tab) and the open chat, which always has one. The main chat is never
 * among them. Before the chat list loads, every stored tab shows.
 */
export function visibleTabs(input: {
  tabs: readonly string[];
  chatIds: ReadonlySet<string> | undefined;
  mainId: string | null | undefined;
  activeId: string | undefined;
}): string[] {
  const shown = input.tabs.filter((id) => id !== input.mainId && (!input.chatIds || input.chatIds.has(id) || id === input.activeId));
  return input.activeId && input.activeId !== input.mainId ? withTab(shown, input.activeId) : shown;
}

/** One bot's stored tabs, with open and close. */
export function useThreadTabs(botId: string) {
  const [tabs, setTabs] = useState<string[]>(() => readTabs()[botId] ?? []);
  useEffect(() => { setTabs(readTabs()[botId] ?? []); }, [botId]);
  const update = useCallback((change: (current: string[]) => string[]) => {
    setTabs((current) => {
      const next = change(current);
      writeTabs({ ...readTabs(), [botId]: next });
      return next;
    });
  }, [botId]);
  const open = useCallback((id: string) => update((current) => withTab(current, id)), [update]);
  const close = useCallback((id: string) => update((current) => withoutTab(current, id).tabs), [update]);
  return { tabs, open, close };
}

// Adapted from Rakazo (apps/web/src/lib/right-panel-state.ts), Apache-2.0. Modified by OwnBot contributors.
import { useCallback, useEffect, useRef, useState } from "react";
import type { Attachment } from "@ownbot/contracts";
import type { BotSection } from "../../app/routes";

export const PANEL_FACES = ["computer", "files", "routines", "settings"] as const;
export type PanelFace = (typeof PANEL_FACES)[number];

export interface PanelFileTab extends Attachment {
  previewPath: string;
  downloadHref: string;
}

export type PanelTab = PanelFace | PanelFileTab;
export type PanelTabId = PanelFace | `file:${string}`;

export function panelTabId(tab: PanelTab): PanelTabId {
  return typeof tab === "string" ? tab : `file:${tab.artifactId}`;
}

/** Computer faces require a local bot and a private chat. */
export function availablePanelFaces(chat: { threadId: string | undefined; groupChat: boolean | undefined; remote?: boolean }): PanelFace[] {
  const computer = !chat.remote && (!chat.threadId || chat.groupChat === false);
  return [...(computer ? (["computer", "files"] as const) : []), "routines", "settings"];
}

interface SidePanelState {
  open: boolean;
  tabs: PanelTab[];
  active: PanelTabId | null;
}

export interface PanelOpenRequest {
  botId: string;
  face: PanelFace;
  section?: BotSection | null;
  routine?: string | undefined;
  nonce: string;
}

const DEFAULT_STATE: SidePanelState = { open: false, tabs: [], active: null };

function isPanelFace(value: unknown): value is PanelFace {
  return typeof value === "string" && (PANEL_FACES as readonly string[]).includes(value);
}

export function sidePanelStorageKey(userId: string | undefined, botId: string): string | undefined {
  return userId ? `ownbot.side-panel.v1:${userId}:${botId}` : undefined;
}

export function readSidePanelState(key: string | undefined): SidePanelState {
  if (!key) return DEFAULT_STATE;
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return DEFAULT_STATE;
    // Preserve older preferences stored as the bare "computer" string.
    if (raw === "computer") return { open: true, tabs: ["computer"], active: "computer" };
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return DEFAULT_STATE;
    const record = parsed as Record<string, unknown>;
    const tabs: PanelFace[] = [];
    if (Array.isArray(record.tabs)) {
      for (const item of record.tabs) {
        if (isPanelFace(item) && !tabs.includes(item)) tabs.push(item);
      }
    }
    const active = isPanelFace(record.active) && tabs.includes(record.active) ? record.active : (tabs[0] ?? null);
    return { open: record.open === true, tabs, active };
  } catch {
    return DEFAULT_STATE;
  }
}

export function writeSidePanelState(key: string | undefined, state: SidePanelState): void {
  if (!key) return;
  try {
    const tabs = state.tabs.filter(isPanelFace);
    // File tabs live in the current chat. While a file is selected, remember the last face view.
    const faceView = state.active && !isPanelFace(state.active) ? readSidePanelState(key) : state;
    const active = isPanelFace(faceView.active) && tabs.includes(faceView.active) ? faceView.active : (tabs[0] ?? null);
    const open = state.open && faceView.open;
    if (!open && tabs.length === 0) {
      window.localStorage.removeItem(key);
    } else {
      window.localStorage.setItem(key, JSON.stringify({ open, tabs, active }));
    }
  } catch {
    // Restricted storage must not prevent opening, closing, or switching panel faces.
  }
}

function applyInitialRequests(
  base: SidePanelState,
  openFromLink: boolean,
  request: PanelOpenRequest | null | undefined,
): SidePanelState {
  let next = base;
  if (openFromLink) {
    const tabs = next.tabs.includes("computer") ? next.tabs : [...next.tabs, "computer" as const];
    next = { open: true, tabs, active: "computer" };
  }
  if (request) {
    const tabs = next.tabs.includes(request.face) ? next.tabs : [...next.tabs, request.face];
    next = { open: true, tabs, active: request.face };
  }
  return next;
}

/** Fixed faces are remembered per user and bot. File tabs are scoped to the mounted chat. */
export function useSidePanelState(
  userId: string | undefined,
  botId: string,
  openFromLink: boolean,
  request?: PanelOpenRequest | null,
) {
  const key = sidePanelStorageKey(userId, botId);
  const matchingRequest = request && request.botId === botId ? request : null;
  const handledNonceRef = useRef<string | null>(null);

  const [store, setStore] = useState(() => ({
    key,
    botId,
    state: applyInitialRequests(readSidePanelState(key), openFromLink, matchingRequest),
    expanded: false,
  }));

  // When userId or botId changes, synchronously read the new bot's stored state so we never
  // flash or overwrite the new bot with the previous bot's panel state.
  let current = store;
  if (store.key !== key || store.botId !== botId) {
    current = { key, botId, state: applyInitialRequests(readSidePanelState(key), openFromLink, matchingRequest), expanded: false };
    setStore(current);
    handledNonceRef.current = null;
  }

  const update = useCallback(
    (updater: (prev: SidePanelState) => SidePanelState) => {
      setStore((prev) => {
        if (prev.key !== key || prev.botId !== botId) return prev;
        const next = updater(prev.state);
        writeSidePanelState(key, next);
        return { ...prev, state: next, expanded: next.open && prev.expanded };
      });
    },
    [botId, key],
  );

  useEffect(() => {
    if (!openFromLink) return;
    update((prev) => {
      const tabs = prev.tabs.includes("computer") ? prev.tabs : [...prev.tabs, "computer" as const];
      return { open: true, tabs, active: "computer" };
    });
  }, [openFromLink, update]);

  useEffect(() => {
    if (!matchingRequest || handledNonceRef.current === matchingRequest.nonce) return;
    handledNonceRef.current = matchingRequest.nonce;
    update((prev) => {
      const tabs = prev.tabs.includes(matchingRequest.face) ? prev.tabs : [...prev.tabs, matchingRequest.face];
      return { open: true, tabs, active: matchingRequest.face };
    });
  }, [matchingRequest, update]);

  const openFace = useCallback(
    (face: PanelFace) => {
      update((prev) => ({
        open: true,
        tabs: prev.tabs.includes(face) ? prev.tabs : [...prev.tabs, face],
        active: face,
      }));
    },
    [update],
  );

  const openFile = useCallback((file: PanelFileTab) => {
    const id = panelTabId(file);
    update((prev) => ({
      open: true,
      tabs: prev.tabs.some((tab) => panelTabId(tab) === id) ? prev.tabs : [...prev.tabs, file],
      active: id,
    }));
  }, [update]);

  const selectTab = useCallback((id: PanelTabId) => {
    update((prev) => prev.tabs.some((tab) => panelTabId(tab) === id) ? { ...prev, open: true, active: id } : prev);
  }, [update]);

  const closeTab = useCallback(
    (id: PanelTabId, availableFaces: readonly PanelFace[] = PANEL_FACES) => {
      update((prev) => {
        const index = prev.tabs.findIndex((tab) => panelTabId(tab) === id);
        if (index === -1) return prev;
        const tabs = prev.tabs.filter((tab) => panelTabId(tab) !== id);
        const neighbor = tabs[Math.min(index, tabs.length - 1)];
        const active = prev.active === id ? (neighbor ? panelTabId(neighbor) : null) : prev.active;
        // Fixed faces retain their shortcut launcher when the last one closes.
        const keepOpen = isPanelFace(id) || tabs.some((tab) => typeof tab !== "string" || availableFaces.includes(tab));
        return { open: prev.open && keepOpen, tabs, active };
      });
    },
    [update],
  );

  const closePanel = useCallback(() => {
    update((prev) => ({ ...prev, open: false }));
  }, [update]);

  const toggleOpen = useCallback(() => {
    update((prev) => {
      if (prev.open) {
        return { ...prev, open: false };
      }
      return {
        ...prev,
        open: true,
        active: prev.active ?? (prev.tabs[0] ? panelTabId(prev.tabs[0]) : null),
      };
    });
  }, [update]);

  return {
    ...current.state,
    expanded: current.expanded,
    toggleExpanded: () => setStore((prev) => ({ ...prev, expanded: !prev.expanded })),
    openFace,
    openFile,
    selectTab,
    closeTab,
    closePanel,
    toggleOpen,
  };
}

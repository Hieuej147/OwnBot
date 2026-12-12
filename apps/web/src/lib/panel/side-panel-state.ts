// Adapted from Rakazo (apps/web/src/lib/right-panel-state.ts), Apache-2.0. Modified by OwnBot contributors.
import { useCallback, useEffect, useRef, useState } from "react";
import type { BotSection } from "../../app/routes";

export const PANEL_FACES = ["computer", "files", "routines", "settings"] as const;
export type PanelFace = (typeof PANEL_FACES)[number];

/**
 * The faces a bot's panel offers, the same for a CLI bot and a remote agent: both use the bot's
 * computer and routines through OwnBot's tools. A group chat's thread has no single bot computer.
 */
export function availablePanelFaces(chat: { threadId: string | undefined; groupChat: boolean | undefined }): PanelFace[] {
  const computer = !chat.threadId || chat.groupChat === false;
  return [...(computer ? (["computer", "files"] as const) : []), "routines", "settings"];
}

export interface SidePanelState {
  open: boolean;
  tabs: PanelFace[];
  active: PanelFace | null;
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
    if (!state.open && state.tabs.length === 0) {
      window.localStorage.removeItem(key);
    } else {
      window.localStorage.setItem(key, JSON.stringify(state));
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

/**
 * Per-(user, bot) side panel state: open flag, open face tabs, and active face, persisted in
 * localStorage with try/catch. Switching bots loads that bot's remembered state immediately.
 */
export function useSidePanelState(
  userId: string | undefined,
  botId: string,
  openFromLink: boolean,
  request?: PanelOpenRequest | null,
) {
  const key = sidePanelStorageKey(userId, botId);
  const matchingRequest = request && request.botId === botId ? request : null;
  const handledNonceRef = useRef<string | null>(null);

  const [store, setStore] = useState<{ key: string | undefined; state: SidePanelState }>(() => ({
    key,
    state: applyInitialRequests(readSidePanelState(key), openFromLink, matchingRequest),
  }));
  const [expanded, setExpanded] = useState(false);

  // When userId or botId changes, synchronously read the new bot's stored state so we never
  // flash or overwrite the new bot with the previous bot's panel state.
  let current = store.state;
  if (store.key !== key) {
    current = applyInitialRequests(readSidePanelState(key), openFromLink, matchingRequest);
    setStore({ key, state: current });
    setExpanded(false);
    handledNonceRef.current = null;
  }

  const update = useCallback(
    (updater: (prev: SidePanelState) => SidePanelState) => {
      setStore((prev) => {
        const base = prev.key === key ? prev.state : readSidePanelState(key);
        const next = updater(base);
        writeSidePanelState(key, next);
        return { key, state: next };
      });
    },
    [key],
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

  const selectFace = useCallback(
    (face: PanelFace) => {
      update((prev) => ({
        open: true,
        tabs: prev.tabs.includes(face) ? prev.tabs : [...prev.tabs, face],
        active: face,
      }));
    },
    [update],
  );

  const closeFace = useCallback(
    (face: PanelFace) => {
      update((prev) => {
        const index = prev.tabs.indexOf(face);
        const tabs = prev.tabs.filter((item) => item !== face);
        const active =
          prev.active === face
            ? (tabs[Math.min(index, tabs.length - 1)] ?? null)
            : prev.active;
        return { open: prev.open, tabs, active };
      });
    },
    [update],
  );

  const closePanel = useCallback(() => {
    setExpanded(false);
    update((prev) => ({ ...prev, open: false }));
  }, [update]);

  const toggleOpen = useCallback(() => {
    update((prev) => {
      if (prev.open) {
        setExpanded(false);
        return { ...prev, open: false };
      }
      return {
        ...prev,
        open: true,
        active: prev.active ?? prev.tabs[0] ?? null,
      };
    });
  }, [update]);

  const changeOpen = useCallback(
    (next: boolean) => {
      if (next) {
        update((prev) => ({ ...prev, open: true, active: prev.active ?? prev.tabs[0] ?? null }));
      } else {
        closePanel();
      }
    },
    [closePanel, update],
  );

  return {
    open: current.open,
    tabs: current.tabs,
    active: current.active,
    expanded,
    setExpanded,
    toggleExpanded: () => setExpanded((value) => !value),
    openFace,
    selectFace,
    closeFace,
    closePanel,
    toggleOpen,
    changeOpen,
  };
}

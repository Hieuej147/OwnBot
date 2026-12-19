import type { ScreenAction, ScreenSession } from "@ownbot/contracts";

const REFRESH_MARGIN_MS = 15_000;

function screenUrl(session: ScreenSession) {
  const url = new URL(session.url);
  const capability = /^\/screen\/([\w.-]+)\/embed\.html$/.exec(url.pathname)?.[1];
  if (!capability || !["https:", "http:"].includes(url.protocol) || url.username || url.password || url.hash) throw new Error("Invalid computer screen URL");
  return { url, capability };
}

export const screenCapability = (session: ScreenSession) => screenUrl(session).capability;

/** The address to open, only when it belongs to the host the person signed in to. */
export function screenSource(session: ScreenSession, hostOrigin: string): string | undefined {
  try {
    const { url } = screenUrl(session);
    return url.origin === new URL(hostOrigin).origin ? url.href : undefined;
  } catch { return undefined; }
}

export type ScreenState = { session?: ScreenSession | undefined; desktopOff?: boolean; busy: boolean; error?: string | undefined };

/** Opens the screen of one running computer, keeps it open, and changes who controls it. */
export function createScreenSession(host: {
  open(action: ScreenAction, takeoverId?: string): Promise<ScreenSession>;
  viewIfAttached(): Promise<ScreenSession | null>;
  renew(session: ScreenSession): Promise<ScreenSession>;
  now(): number;
  later(callback: () => void, ms: number): () => void;
}) {
  let state: ScreenState = { busy: false };
  let closed = false;
  let cancelRefresh: (() => void) | undefined;
  const listeners = new Set<() => void>();
  function update(next: ScreenState) {
    if (closed) return;
    state = next;
    cancelRefresh?.();
    cancelRefresh = state.session && !state.busy
      ? host.later(() => { void refresh(); }, Math.max(0, Date.parse(state.session.expiresAt) - host.now() - REFRESH_MARGIN_MS)) : undefined;
    listeners.forEach((listener) => listener());
  }
  async function act(action: ScreenAction, takeoverId?: string): Promise<boolean> {
    if (closed || state.busy) return false;
    const previous = state.session;
    const desktopOff = state.desktopOff;
    update({ ...state, busy: true, error: undefined });
    try { update({ session: await host.open(action, takeoverId), busy: false }); return !closed; }
    catch {
      update({ session: previous, desktopOff, busy: false, error: action === "view" ? "Could not connect to the computer screen." : "Could not complete that action. Try again." });
      return false;
    }
  }
  async function watch(error?: string) {
    try {
      const session = await host.viewIfAttached();
      update(session ? { session, busy: false, error } : { desktopOff: true, busy: false });
    } catch {
      update({ busy: false, error: error ? "Could not reconnect to the computer screen." : "Could not connect to the computer screen." });
    }
  }
  async function refresh(): Promise<void> {
    if (closed || state.busy) return;
    const current = state.session;
    update({ ...state, busy: true, error: undefined });
    if (current?.mode !== "control") { await watch(); return; }
    try { update({ session: await host.renew(current), busy: false }); return; } catch { if (closed) return; }
    await watch("Control ended. Take control to use the screen again.");
  }
  return {
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    snapshot: () => state,
    act, refresh,
    async preview(desktopAttached: boolean | undefined) {
      if (desktopAttached && !state.session) await refresh();
    },
    close() { closed = true; cancelRefresh?.(); },
  };
}

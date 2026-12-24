import { createContext, useCallback, useContext, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useBlocker } from "react-router-dom";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../ui/dialog";

type DraftState = { dirty: boolean; busy: boolean };
const Context = createContext({
  register: (_id: string, _state: DraftState | null) => {},
  leave: (action: () => void) => action(),
});

/**
 * Tracks booleans only: draft values, especially secrets, stay in their form. `blockNavigation`
 * also stops a route change (a link elsewhere on the page, Back) while a draft is unsaved; it needs
 * a data router.
 */
export function DraftGuard({ children, blockNavigation = false }: { children: ReactNode; blockNavigation?: boolean }) {
  const drafts = useRef(new Map<string, DraftState>());
  const [pending, setPending] = useState<{ action: () => void; cancel?: () => void } | null>(null);
  const [blocked, setBlocked] = useState(false);
  // An action the person already agreed to discard for may navigate; it is not asked about twice.
  const confirmed = useRef(false);
  const register = useCallback((id: string, state: DraftState | null) => {
    if (state) drafts.current.set(id, state); else drafts.current.delete(id);
    if (![...drafts.current.values()].some((draft) => draft.busy)) setBlocked(false);
  }, []);
  const ask = useCallback((action: () => void, cancel?: () => void) => {
    const states = [...drafts.current.values()];
    if (states.some((state) => state.busy)) { setBlocked(true); cancel?.(); return; }
    setBlocked(false);
    if (states.some((state) => state.dirty)) setPending(cancel ? { action, cancel } : { action }); else action();
  }, []);
  const leave = useCallback((action: () => void) => ask(action), [ask]);
  const hasDraft = useCallback(() => {
    if (confirmed.current) return false;
    return [...drafts.current.values()].some((state) => state.dirty || state.busy);
  }, []);
  useEffect(() => {
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if ([...drafts.current.values()].some((state) => state.dirty || state.busy)) { event.preventDefault(); event.returnValue = ""; }
    };
    window.addEventListener("beforeunload", beforeUnload);
    return () => window.removeEventListener("beforeunload", beforeUnload);
  }, []);
  const discard = () => {
    const current = pending;
    setPending(null);
    confirmed.current = true;
    current?.action();
    // The router checks blockers when a navigation starts, synchronously; a later navigation is asked again.
    setTimeout(() => { confirmed.current = false; }, 0);
  };
  return <Context.Provider value={{ register, leave }}>
    {blocked && <p role="status" className="fixed bottom-4 left-1/2 z-[60] -translate-x-1/2 rounded-xl border border-border bg-popover shadow-floating p-3 text-sm">Wait for the current save to finish, then try again.</p>}
    {children}
    {blockNavigation && <RouteBlocker hasDraft={hasDraft} onBlocked={ask} />}
    <Dialog open={pending !== null} onOpenChange={(open) => { if (!open) { pending?.cancel?.(); setPending(null); } }}>
      <DialogContent>
        <DialogTitle>Discard unsaved changes?</DialogTitle>
        <DialogDescription>Your changes have not been saved.</DialogDescription>
        <div className="flex gap-2"><Button variant="outline" onClick={() => { pending?.cancel?.(); setPending(null); }}>Keep editing</Button><Button onClick={discard}>Discard changes</Button></div>
      </DialogContent>
    </Dialog>
  </Context.Provider>;
}

/** Holds a route change while a draft is open and hands it to the guard's question. */
function RouteBlocker({ hasDraft, onBlocked }: { hasDraft: () => boolean; onBlocked: (proceed: () => void, cancel: () => void) => void }) {
  const blocker = useBlocker(({ currentLocation, nextLocation }) =>
    (currentLocation.pathname !== nextLocation.pathname || currentLocation.search !== nextLocation.search) && hasDraft());
  useEffect(() => {
    if (blocker.state === "blocked") onBlocked(() => blocker.proceed(), () => blocker.reset());
  }, [blocker, onBlocked]);
  return null;
}

export function useDraftState(dirty: boolean, busy = false) {
  const id = useId();
  const { register } = useContext(Context);
  useEffect(() => { register(id, { dirty, busy }); return () => register(id, null); }, [id, register, dirty, busy]);
  return () => register(id, { dirty: false, busy: false });
}
export function useLeaveGuard() { return useContext(Context).leave; }

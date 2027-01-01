import { createContext, useContext } from "react";
import { HostDeviceCreatedSchema, MeResponseSchema, type MeResponse } from "@ownbot/contracts";
import { z } from "zod";
import { createHostRequest, foregroundRequest, hostOrigin, type HostRequest } from "../api/host";
import { HostResponseError, hostJson } from "../api/json";

/** A verified sign-in to one host. Everything saved or cached belongs to one (origin, userId) pair. */
export interface Session {
  origin: string;
  userId: string;
  /** Adds the device key and refuses other origins and redirects. Use it for every request. */
  request: HostRequest;
  /** Aborted when the app leaves the foreground; undefined while it is in the background. */
  foreground: AbortSignal | undefined;
  /** Forgets the key and saved data on this phone. A refused key (401) ends the session the same way. */
  signOut: () => void;
}

const SessionContext = createContext<Session | undefined>(undefined);
export const SessionProvider = SessionContext.Provider;

export function useSession(): Session {
  const session = useContext(SessionContext);
  if (!session) throw new Error("useSession needs a signed-in session.");
  return session;
}

const keySchema = HostDeviceCreatedSchema.shape.key;
const storedSchema = z.object({ origin: z.string(), key: keySchema, me: MeResponseSchema }).strict();
type StoredSession = z.infer<typeof storedSchema>;

export function parseStoredSession(value: string, development: boolean): StoredSession {
  const stored = storedSchema.parse(JSON.parse(value));
  return { ...stored, origin: hostOrigin(stored.origin, development) };
}

type SessionState =
  | { status: "loading" | "signed-out"; notice?: string }
  | { status: "signed-in"; session: Session; me: MeResponse; lifetime: AbortSignal };

interface Dependencies {
  transport: HostRequest;
  development: boolean;
  read: () => Promise<string | null>;
  write: (value: string) => Promise<void>;
  erase: () => Promise<void>;
  clearData: () => Promise<void>;
}

const rejectedKey = "This device key no longer works. Create a new key in OwnBot settings.";
const aborted = () => new DOMException("The session changed or went into the background.", "AbortError");
/** Coming back to the app checks the identity again only this long after the last check; any 401 signs out sooner. */
const VERIFY_INTERVAL_MS = 5 * 60_000;

export function createSessionController(deps: Dependencies) {
  let state: SessionState = { status: "loading" };
  let lifetime = new AbortController();
  let foreground: AbortSignal | undefined;
  let raw: HostRequest | undefined;
  let persistence = Promise.resolve();
  let opening: Promise<void> | undefined;
  // When the identity of this sign-in generation was last checked, or is being checked.
  let verified: { generation: AbortSignal; at: number } | undefined;
  const listeners = new Set<() => void>();

  function publish(next: SessionState) {
    state = next;
    listeners.forEach((listener) => listener());
  }

  function serialize(operation: () => Promise<void>) {
    const result = persistence.then(operation);
    persistence = result.catch(() => undefined);
    return result;
  }

  function clear(revoke: boolean, notice?: string) {
    const previous = raw;
    raw = undefined;
    lifetime.abort();
    lifetime = new AbortController();
    const current = lifetime.signal;
    const cleanup = serialize(async () => {
      const results = await Promise.allSettled([deps.erase(), deps.clearData()]);
      if (results.some((result) => result.status === "rejected") && !current.aborted) {
        publish({ status: "signed-out", notice: "Could not clear the saved sign-in. Try connecting again to replace it." });
      }
    });
    publish({ status: "signed-out", notice });
    const active = foreground;
    if (revoke && previous && active && !active.aborted) {
      const timeout = new AbortController();
      const timer = setTimeout(() => timeout.abort(), 3_000);
      const stop = () => { clearTimeout(timer); timeout.abort(); };
      active.addEventListener("abort", stop, { once: true });
      void previous("/api/me/devices/current", { method: "DELETE", signal: timeout.signal })
        .then(async (response) => { await response.body?.cancel(); }, () => undefined)
        .catch(() => undefined)
        .finally(() => { clearTimeout(timer); active.removeEventListener("abort", stop); });
    }
    return cleanup;
  }

  function activate(stored: StoredSession, transport: HostRequest) {
    const generation = lifetime.signal;
    raw = transport;
    const request: HostRequest = async (path, init) => {
      const active = foreground;
      if (generation.aborted || !active || active.aborted) throw aborted();
      const signal = AbortSignal.any([generation, active, ...(init?.signal ? [init.signal] : [])]);
      if (signal.aborted) throw aborted();
      const response = await transport(path, { ...init, signal });
      if (!generation.aborted && !active.aborted && response.status === 401) void clear(false, rejectedKey);
      if (signal.aborted) {
        void response.body?.cancel().catch(() => undefined);
        throw aborted();
      }
      return response;
    };
    const activated = { status: "signed-in", me: stored.me, lifetime: generation, session: {
      origin: stored.origin, userId: stored.me.user.id, request, foreground,
      signOut() { if (!generation.aborted) void clear(true); },
    } } as const;
    publish(activated);
    return activated;
  }

  async function verify(active: AbortSignal, signedIn: Extract<SessionState, { status: "signed-in" }>) {
    const { session, lifetime: generation } = signedIn;
    if (verified?.generation === generation && Date.now() - verified.at < VERIFY_INTERVAL_MS) return;
    const attempt = { generation, at: Date.now() };
    verified = attempt;
    try {
      const me = await hostJson(session.request, "/api/me", MeResponseSchema);
      if (active.aborted || generation.aborted || state.status !== "signed-in") return;
      if (me.user.id !== session.userId) { void clear(false, rejectedKey); return; }
      // An unchanged identity keeps the same state, so nothing re-renders.
      if (JSON.stringify(me) !== JSON.stringify(state.me)) publish({ ...state, me });
    } catch {
      // Offline startup can use the identity that was verified before it was saved. Check again on the next return.
      if (verified === attempt) verified = undefined;
    }
  }

  function restore() {
    const generation = lifetime.signal;
    if (opening || state.status !== "loading") return opening;
    opening = (async () => {
      try {
        const value = await deps.read();
        if (generation.aborted) return;
        if (!value) { publish({ status: "signed-out" }); return; }
        const stored = parseStoredSession(value, deps.development);
        const restored = activate(stored, createHostRequest(stored.origin, stored.key, deps.transport));
        if (foreground && !foreground.aborted) void verify(foreground, restored);
      } catch {
        if (!generation.aborted) publish({ status: "signed-out", notice: "Could not open the saved sign-in. Unlock your device and try again." });
      } finally { opening = undefined; }
    })();
    return opening;
  }

  function setForeground(signal: AbortSignal | undefined) {
    if (foreground === signal) return;
    foreground = signal;
    if (state.status === "signed-in") {
      const next = { ...state, session: { ...state.session, foreground: signal } };
      publish(next);
      if (signal && !signal.aborted) void verify(signal, next);
    } else if (signal && !signal.aborted) void restore();
  }

  async function connect(address: string, input: string, cancel?: AbortSignal) {
    const origin = hostOrigin(address, deps.development);
    const parsed = keySchema.safeParse(input.trim());
    if (!parsed.success) throw new Error("Paste a valid device key from OwnBot settings.");
    const active = foreground;
    if (!active || active.aborted) throw aborted();
    if (raw || state.status === "loading") void clear(true);
    else { lifetime.abort(); lifetime = new AbortController(); }
    const generation = lifetime.signal;
    const signal = AbortSignal.any([active, generation, ...(cancel ? [cancel] : [])]);
    const transport = createHostRequest(origin, parsed.data, deps.transport);
    let me: MeResponse;
    try {
      me = await hostJson(foregroundRequest(transport, signal), "/api/me", MeResponseSchema);
    } catch (error) {
      if (signal.aborted) throw aborted();
      if (error instanceof HostResponseError && (error.status === 401 || error.status === 403)) throw new Error(rejectedKey);
      throw new Error("Could not verify the key. Check the host address and your connection, then try again.");
    }
    const stored = { origin, key: parsed.data, me };
    try {
      await serialize(async () => {
        if (signal.aborted) throw aborted();
        await deps.clearData();
        if (signal.aborted) throw aborted();
        await deps.write(JSON.stringify(stored));
        if (signal.aborted) { await deps.erase(); throw aborted(); }
        activate(stored, transport);
      });
    } catch {
      if (signal.aborted) throw aborted();
      throw new Error("Could not save the device key. Unlock your device and try again.");
    }
  }

  return {
    getState: () => state,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    setForeground, connect,
  };
}

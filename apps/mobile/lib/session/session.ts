import { createContext, useContext } from "react";
import type { HostRequest } from "../api/host";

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

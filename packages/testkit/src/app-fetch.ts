import type { Hono } from "hono";
import { vi } from "vitest";
import { asUser } from "./harness.ts";

export interface RecordedRequest {
  method: string;
  path: string;
  /** Whether the web client asked the browser to send its cookies (the session) with the request. */
  credentials: RequestCredentials | undefined;
  /** Whether the web client tried to name a user itself (it must not: the session does). */
  sentUserHeader: boolean;
}

let acting: string | undefined;

/**
 * Points the global fetch at an in-process app, so the web client code (apiFetch and everything
 * built on it) runs against the real routes, as the browser does: the acting user's session cookie
 * and the page's origin are added the way a browser adds them. Undo with vi.unstubAllGlobals().
 */
export function routeFetchToApp(app: Hono): RecordedRequest[] {
  const requests: RecordedRequest[] = [];
  acting = undefined;
  vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const headers = new Headers(init?.headers);
    requests.push({ method: init?.method ?? "GET", path: url, credentials: init?.credentials, sentUserHeader: headers.has("x-user-id") });
    if (acting && init?.credentials !== "omit") for (const [name, value] of Object.entries(asUser(acting))) headers.set(name, value);
    return Promise.resolve(app.request(url, { ...init, headers }));
  });
  return requests;
}

/** The signed-in user of the browser routeFetchToApp stands in for (signInAs first). */
export function actAs(userId: string): void {
  acting = userId;
}

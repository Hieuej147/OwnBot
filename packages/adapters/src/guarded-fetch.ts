import { ReadableStream } from "node:stream/web";
import { GuardedHttpError, type GuardedRequestInput, guardedRequest } from "./guarded-http.ts";

export type GuardedFetchOptions = Pick<
  GuardedRequestInput,
  "allowPrivate" | "connectTimeoutMs" | "idleTimeoutMs" | "maxBodyBytes" | "resolve" | "onRequestSent"
> & { methods?: readonly GuardedRequestInput["method"][] };

export type GuardedFetchInit = RequestInit & {
  /** For this call, in place of the configured one: what is left of a longer deadline. */
  connectTimeoutMs?: number;
};

/** Called with a plain RequestInit, it is a WHATWG fetch. */
export type GuardedFetch = (input: Parameters<typeof fetch>[0], init?: GuardedFetchInit) => Promise<Response>;

const METHODS = ["GET", "POST", "DELETE"] as const;
/** Statuses a Response may not have a body with. */
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

/**
 * guardedRequest with the signature of WHATWG fetch, for code that takes a fetch.
 * What it does not implement is refused, not ignored: a Request object, a body other than a string,
 * another method, and following a redirect (only `redirect: "manual"` lets a 3xx through). The
 * caller applies the static rules of the URL first; the address checks and the pinning always run.
 */
export function createGuardedFetch({ methods = METHODS, ...options }: GuardedFetchOptions): GuardedFetch {
  const allowed = new Set<string>(methods);
  return async (input, init) => {
    if (input instanceof Request) throw new TypeError("guarded fetch takes a URL, not a Request");
    const method = init?.method ?? "GET";
    if (!allowed.has(method)) throw new TypeError(`guarded fetch does not send ${method}`);
    const body = init?.body ?? undefined;
    if (body !== undefined && typeof body !== "string") throw new TypeError("guarded fetch only sends a string body");
    const redirect = init?.redirect;
    if (redirect === "follow") throw new TypeError("guarded fetch never follows a redirect");

    const response = await guardedRequest({
      ...options,
      connectTimeoutMs: init?.connectTimeoutMs ?? options.connectTimeoutMs,
      url: String(input),
      method: method as GuardedRequestInput["method"],
      headers: Object.fromEntries(new Headers(init?.headers)),
      ...(body !== undefined ? { body } : {}),
      signal: init?.signal ?? new AbortController().signal,
      redirect: redirect === "manual" ? "manual" : "error",
    });

    const { status, headers } = response;
    if (NULL_BODY_STATUSES.has(status) || status < 200 || status > 599) {
      await response.body[Symbol.asyncIterator]().return?.();
      if (status < 200 || status > 599) throw new GuardedHttpError("unexpected_response", status);
      return new Response(null, { status, headers });
    }
    // Cancelling the stream returns the iterator, which closes the connection.
    const bodyStream = ReadableStream.from(response.body) as unknown as ConstructorParameters<typeof Response>[0];
    return new Response(bodyStream, { status, headers });
  };
}

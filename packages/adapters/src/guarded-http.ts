import { lookup as dnsLookup } from "node:dns/promises";
import type { LookupAddress } from "node:dns";
import { type IncomingMessage, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { LookupFunction } from "node:net";
import { classifyAddress, hostAddress } from "./address.ts";

/** Guarded requests report failure reasons without including the remote response. */
export type GuardedHttpFailure =
  | "dns_failed"
  | "address_not_allowed"
  | "connect_failed"
  | "connect_timeout"
  | "redirect"
  | "unexpected_response"
  | "disconnected"
  | "idle_timeout"
  | "too_large"
  | "aborted";

export class GuardedHttpError extends Error {
  constructor(
    readonly failure: GuardedHttpFailure,
    /** The response status, when one came. */
    readonly status?: number,
  ) {
    super(`guarded request failed: ${failure}${status !== undefined ? ` (${status})` : ""}`);
    this.name = "GuardedHttpError";
  }
}

/** Resolves a host name to every address it has (the default: the system resolver). */
export type Resolver = (hostname: string) => Promise<LookupAddress[]>;

const systemResolver: Resolver = (hostname) => dnsLookup(hostname, { all: true });

/** How much of an unexpected response body is read before the connection is dropped. */
const UNEXPECTED_BODY_READ_BYTES = 4 * 1024;

export interface GuardedRequestInput {
  /** An http(s) URL already past its static rules (endpoint-url). */
  url: string;
  method: "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE" | "OPTIONS";
  headers: Record<string, string>;
  body?: string;
  binaryBody?: Uint8Array;
  /** Aborts the request and the body at any point. */
  signal: AbortSignal;
  /** Private addresses (loopback, RFC 1918, …) may be dialled: the operator named the target. */
  allowPrivate: boolean;
  /** Cleartext requests with credentials may only dial a private address. */
  requirePrivate?: boolean;
  /** From the start (name resolution included) until the response headers. */
  connectTimeoutMs: number;
  /** Longest silence between two chunks of the body. */
  idleTimeoutMs: number;
  /** Most body bytes read; more fails the read with "too_large". */
  maxBodyBytes: number;
  /** When set, a non-2xx status or another media type fails with "unexpected_response". */
  expectContentType?: string;
  /**
   * "manual" returns a 3xx with its headers and an empty body, for a caller that checks the next hop
   * itself. Default "error": a 3xx fails with "redirect". Nothing here ever follows one.
   */
  redirect?: "error" | "manual";
  /** The request, headers included, was written to the connection; never called when the dial failed first. */
  onRequestSent?(): void;
  /** Default: the system resolver. */
  resolve?: Resolver;
}

export interface GuardedResponse {
  status: number;
  headers: Headers;
  /** The body, chunk by chunk; the next chunk is read only when asked for (backpressure). */
  body: AsyncIterable<Uint8Array>;
  /** The address the connection went to. */
  address: string;
}

/**
 * The address to dial for `hostname`: the literal itself, or the first address it resolves to.
 * Every resolved address must be dialable, not just the one used: a name that also points at a
 * forbidden address is refused as a whole.
 */
async function pinnedAddress(hostname: string, allowPrivate: boolean, resolve: Resolver, requirePrivate = false): Promise<LookupAddress> {
  const literal = hostAddress(hostname);
  let addresses: LookupAddress[];
  if (literal !== null) {
    addresses = [{ address: literal, family: literal.includes(":") ? 6 : 4 }];
  } else {
    try {
      addresses = await resolve(hostname);
    } catch {
      throw new GuardedHttpError("dns_failed");
    }
  }
  if (addresses.length === 0) throw new GuardedHttpError("dns_failed");
  for (const { address } of addresses) {
    const kind = classifyAddress(address);
    if (kind === null || kind === "never" || (kind === "private" && !allowPrivate) || (requirePrivate && kind !== "private")) {
      throw new GuardedHttpError("address_not_allowed");
    }
  }
  return addresses[0]!;
}

/** A lookup that answers every query with the pinned address, whatever name it is asked for. */
function pinnedLookup(pinned: LookupAddress): LookupFunction {
  return (_hostname, options, callback) => {
    if (options.all) callback(null, [pinned]);
    else callback(null, pinned.address, pinned.family);
  };
}

/**
 * One request to a remote endpoint: the host is resolved once, every
 * address checked, and the socket connects to the checked address (no second resolution, so no
 * DNS rebinding between check and connect); redirects are refused, not followed; the connection
 * and the body have time and size limits. Rejects with GuardedHttpError, or the abort reason.
 */
export async function guardedRequest(input: GuardedRequestInput): Promise<GuardedResponse> {
  const url = new URL(input.url);
  input.signal.throwIfAborted();
  const deadline = Date.now() + input.connectTimeoutMs;
  let resolveTimer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  // A lookup cannot be cancelled and may never settle: an abort or the timeout leaves it behind.
  const pinned = await Promise.race([
    pinnedAddress(url.hostname, input.allowPrivate, input.resolve ?? systemResolver, input.requirePrivate),
    new Promise<never>((_, reject) => {
      resolveTimer = setTimeout(() => reject(new GuardedHttpError("connect_timeout")), input.connectTimeoutMs);
      onAbort = () => reject(input.signal.reason);
      input.signal.addEventListener("abort", onAbort, { once: true });
    }),
  ]).finally(() => {
    clearTimeout(resolveTimer);
    input.signal.removeEventListener("abort", onAbort!);
  });
  input.signal.throwIfAborted();

  const send = url.protocol === "https:" ? httpsRequest : httpRequest;
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    const request = send(url, {
      method: input.method,
      headers: input.headers,
      lookup: pinnedLookup(pinned),
      // One request per connection: nothing is shared with another dial.
      agent: false,
      signal: input.signal,
    });
    const timer = setTimeout(() => request.destroy(new GuardedHttpError("connect_timeout")), Math.max(0, deadline - Date.now()));
    request.once("response", (incoming) => {
      clearTimeout(timer);
      resolve(incoming);
    });
    request.once("error", (error) => {
      clearTimeout(timer);
      const code = (error as NodeJS.ErrnoException).code;
      reject(failureOf(error, input.signal, code?.startsWith("HPE_") ? "unexpected_response" : "connect_failed"));
    });
    if (input.onRequestSent) request.once("finish", input.onRequestSent);
    request.end(input.binaryBody ?? input.body);
  });

  const status = response.statusCode ?? 0;
  if (status >= 300 && status < 400) {
    response.destroy();
    if (input.redirect !== "manual") throw new GuardedHttpError("redirect", status);
    return { status, headers: headersOf(response), body: emptyBody(), address: pinned.address };
  }
  if (input.expectContentType !== undefined) {
    const mediaType = (response.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
    if (status < 200 || status >= 300 || mediaType !== input.expectContentType) {
      await readSome(response, UNEXPECTED_BODY_READ_BYTES, input.idleTimeoutMs);
      throw new GuardedHttpError("unexpected_response", status);
    }
  }
  return { status, headers: headersOf(response), body: limitedBody(response, input), address: pinned.address };
}

async function* emptyBody(): AsyncGenerator<Uint8Array> {}

/** The response's headers; one Node let through but Headers refuses drops the response. */
function headersOf(response: IncomingMessage): Headers {
  const headers = new Headers();
  try {
    for (const [name, value] of Object.entries(response.headers)) {
      for (const each of [value ?? []].flat()) headers.append(name, each);
    }
  } catch {
    response.destroy();
    throw new GuardedHttpError("unexpected_response", response.statusCode);
  }
  return headers;
}

/** A request error as a GuardedHttpError (`otherwise` for a socket error), or the abort reason. */
function failureOf(error: unknown, signal: AbortSignal, otherwise: GuardedHttpFailure): unknown {
  if (signal.aborted) return signal.reason;
  if (error instanceof GuardedHttpError) return error;
  return new GuardedHttpError(otherwise);
}

/** Reads up to `maxBytes` of a body, then drops the connection; never longer than one idle period. */
async function readSome(response: IncomingMessage, maxBytes: number, idleTimeoutMs: number): Promise<void> {
  const timer = setTimeout(() => response.destroy(), idleTimeoutMs);
  let read = 0;
  try {
    for await (const chunk of response) {
      read += (chunk as Buffer).length;
      if (read >= maxBytes) break;
    }
  } catch {
    // The body is dropped anyway.
  } finally {
    clearTimeout(timer);
    response.destroy();
  }
}

/**
 * The body with the idle timeout and the size cap applied; the connection closes when the reader
 * stops. Chunks are taken off the response as they come and the response is paused while one
 * waits for the reader (backpressure). A remote that closes before the body ended (FIN or RST)
 * still has every byte that reached the response read before the failure: Node destroys the
 * response on the socket's close, which drops what the response buffers, so that is taken first,
 * by a close listener that runs before Node's. Bytes still in the kernel when an RST arrives are
 * lost: TCP discards them, nothing here can read them. An abort and the idle timeout fail the read
 * at once.
 */
function limitedBody(response: IncomingMessage, input: Pick<GuardedRequestInput, "idleTimeoutMs" | "maxBodyBytes" | "signal">): AsyncGenerator<Uint8Array> {
  const queue: Buffer[] = [];
  // Set by the listeners: asserted, not annotated, so the reads below are not narrowed to null.
  let ended = null as { error?: unknown } | null;
  let wake: (() => void) | null = null;
  const notify = () => {
    wake?.();
    wake = null;
  };
  const onData = (chunk: Buffer) => {
    queue.push(chunk);
    response.pause();
    notify();
  };
  const onEnd = () => {
    ended ??= {};
    notify();
  };
  const onError = (error: unknown) => {
    if (error instanceof GuardedHttpError || input.signal.aborted) queue.length = 0;
    ended ??= { error };
    notify();
  };
  const onSocketClose = () => {
    // read() hands each buffered chunk to onData; a destroyed response reads nothing.
    while (response.read() !== null);
  };
  const socket = response.socket;
  response.on("data", onData);
  response.once("end", onEnd);
  response.once("error", onError);
  response.once("close", onEnd);
  // Before Node's own close listener, which destroys a response that did not end.
  socket?.prependOnceListener("close", onSocketClose);

  const body = (async function* () {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => response.destroy(new GuardedHttpError("idle_timeout")), input.idleTimeoutMs);
    };
    let read = 0;
    try {
      arm();
      for (;;) {
        input.signal.throwIfAborted();
        const chunk = queue.shift();
        if (chunk) {
          read += chunk.length;
          if (read > input.maxBodyBytes) throw new GuardedHttpError("too_large");
          // Paused while the reader handles the chunk: the silence of the remote is what is timed.
          clearTimeout(timer);
          yield chunk;
          arm();
          continue;
        }
        if (ended) {
          if ("error" in ended) throw ended.error;
          // Closed without its end: the remote left mid-body.
          if (!response.complete) throw new GuardedHttpError("disconnected");
          return;
        }
        const waiting = new Promise<void>((resolve) => (wake = resolve));
        response.resume();
        await waiting;
      }
    } catch (error) {
      throw failureOf(error, input.signal, "disconnected");
    } finally {
      clearTimeout(timer);
      response.off("data", onData);
      response.off("end", onEnd);
      response.off("error", onError);
      response.off("close", onEnd);
      socket?.off("close", onSocketClose);
      response.destroy();
    }
  })();
  // A generator never started skips its finally: a reader that gives up before the first chunk
  // must still close the connection.
  const stop = body.return.bind(body);
  body.return = (value) => {
    response.destroy();
    return stop(value);
  };
  return body;
}

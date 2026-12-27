import { type ClientRequestArgs, type IncomingHttpHeaders, request as httpRequest } from "node:http";
import type { Socket } from "node:net";
import { Readable } from "node:stream";

/** Opens a TCP stream to a computer endpoint. */
export type ComputerConnector = (host: string, port: number, signal?: AbortSignal) => Promise<Socket>;

const CONNECT_TIMEOUT_MS = 5_000;

/**
 * In Compose the API and worker run on their own bridge networks and cannot route to a computer's
 * bridge. The supervisor runs in the host network: it accepts CONNECT for a running computer's
 * endpoint, authenticated with the supervisor token, over the private socket the API and worker
 * already use for its HTTP API.
 */
export function supervisorConnector(supervisorUrl: string, token: string): ComputerConnector {
  const base = new URL(supervisorUrl);
  const host = base.hostname.replace(/^\[(.*)\]$/, "$1");
  const port = Number(base.port || 80);
  return (target, targetPort, signal) => new Promise<Socket>((resolve, reject) => {
    signal?.throwIfAborted();
    const request = httpRequest({
      method: "CONNECT", host, port, path: `${target}:${targetPort}`, agent: false,
      headers: { "proxy-authorization": `Bearer ${token}` },
    });
    const fail = (error: Error) => { detach(); request.destroy(); reject(error); };
    const abort = () => fail(new Error("computer tunnel aborted"));
    const timer = setTimeout(() => fail(new Error("computer tunnel timed out")), CONNECT_TIMEOUT_MS);
    const detach = () => { clearTimeout(timer); signal?.removeEventListener("abort", abort); };
    signal?.addEventListener("abort", abort, { once: true });
    request.once("error", fail);
    request.once("connect", (response, socket, head) => {
      detach();
      if (response.statusCode !== 200 || head.length) {
        socket.destroy();
        reject(new Error(`computer tunnel refused (${response.statusCode})`));
        return;
      }
      resolve(socket);
    });
    request.end();
  });
}

/** Request options that open the connection through `connect` instead of dialing `host:port`. */
export function connectorRequestOptions(connect: ComputerConnector, host: string, port: number, signal?: AbortSignal): Pick<ClientRequestArgs, "createConnection"> {
  return {
    createConnection: (_options, created) => {
      connect(host, port, signal).then((socket) => created(null, socket), (error: Error) => created(error, undefined as never));
      return undefined;
    },
  };
}

function responseHeaders(headers: IncomingHttpHeaders): Headers {
  const result = new Headers();
  for (const [name, value] of Object.entries(headers)) {
    for (const item of Array.isArray(value) ? value : value === undefined ? [] : [value]) result.append(name, item);
  }
  return result;
}

/**
 * A fetch for computer endpoints that connects through `connect`. It covers what the computer client
 * sends: a string or stream body, an abort signal, and no redirects.
 */
export function connectorFetch(connect: ComputerConnector): typeof globalThis.fetch {
  return (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const signal = init.signal ?? undefined;
    signal?.throwIfAborted();
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((value, name) => { headers[name] = value; });
    return await new Promise<Response>((resolve, reject) => {
      const request = httpRequest({
        method: init.method ?? "GET", host: url.hostname, port: Number(url.port), path: `${url.pathname}${url.search}`, headers,
        ...connectorRequestOptions(connect, url.hostname, Number(url.port), signal),
      });
      const abort = () => request.destroy(signal?.reason instanceof Error ? signal.reason : new Error("aborted"));
      signal?.addEventListener("abort", abort, { once: true });
      request.once("close", () => signal?.removeEventListener("abort", abort));
      request.once("error", reject);
      request.once("response", (response) => {
        const status = response.statusCode ?? 502;
        if (status >= 300 && status < 400) {
          response.destroy();
          reject(new TypeError("redirects are not followed"));
          return;
        }
        const empty = status === 204 || status === 205 || status === 304 || init.method === "HEAD";
        if (empty) response.resume();
        resolve(new Response(empty ? null : Readable.toWeb(response) as ReadableStream<Uint8Array>,
          { status, statusText: response.statusMessage ?? "", headers: responseHeaders(response.headers) }));
      });
      const body = init.body;
      if (body === undefined || body === null) request.end();
      else if (typeof body === "string") request.end(body);
      else if (body instanceof ReadableStream) Readable.fromWeb(body as never).on("error", (error) => request.destroy(error)).pipe(request);
      else request.destroy(new TypeError("unsupported request body"));
    });
  }) as typeof globalThis.fetch;
}

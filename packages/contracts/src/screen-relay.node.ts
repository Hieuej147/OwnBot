// Adapted from Rakazo (apps/api/src/screen-proxy.ts), Apache-2.0. Modified by OwnBot contributors.
import { createHash } from "node:crypto";
import { type IncomingMessage, type ServerResponse, request } from "node:http";
import { type Duplex, Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

export function screenSocketHandshake(incoming: IncomingMessage) {
  const key = incoming.headers["sec-websocket-key"];
  const protocol = incoming.headers["sec-websocket-protocol"];
  if (incoming.method !== "GET" || incoming.headers.upgrade?.toLowerCase() !== "websocket" ||
      incoming.headers["sec-websocket-version"] !== "13" ||
      typeof key !== "string" || !/^[A-Za-z0-9+/]{22}==$/.test(key) ||
      (protocol !== undefined && protocol !== "binary")) return null;
  const accept = createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  return {
    key, protocol, accept,
    response: [
      "HTTP/1.1 101 Switching Protocols", "Connection: Upgrade", "Upgrade: websocket",
      `Sec-WebSocket-Accept: ${accept}`,
      ...(protocol ? [`Sec-WebSocket-Protocol: ${protocol}`] : []),
    ].join("\r\n") + "\r\n\r\n",
  };
}

export const COMPUTER_RETIRING = "Computer is retiring";

/** Send a WebSocket Going Away frame and bound the time a stalled viewer can take to close. */
export function closeRetiringViewer(socket: Duplex): void {
  if (socket.destroyed) return;
  if (socket.writableEnded) { socket.destroy(); return; }
  const reason = Buffer.from(COMPUTER_RETIRING);
  const deadline = setTimeout(() => socket.destroy(), 1_000).unref();
  socket.once("close", () => clearTimeout(deadline));
  socket.end(Buffer.concat([Buffer.from([0x88, reason.length + 2, 0x03, 0xe9]), reason]), () => socket.destroy());
}

/** A fixed-destination WebSocket upgrade. Only handshake fields cross a trust boundary. */
export function relayScreenSocket(
  incoming: IncomingMessage, client: Duplex, head: Buffer, destination: URL,
  authorization?: string, signal?: AbortSignal, beforeConnect?: () => Promise<void>,
): void {
  const handshake = screenSocketHandshake(incoming);
  if (client.destroyed || signal?.aborted || !handshake) {
    client.destroy();
    return;
  }
  const { key, protocol, accept } = handshake;
  let upstream: Duplex | undefined;
  let upgraded = false;
  const dial = request(destination, {
    headers: {
      connection: "Upgrade", upgrade: "websocket",
      "sec-websocket-key": key, "sec-websocket-version": "13",
      ...(protocol ? { "sec-websocket-protocol": protocol } : {}),
      ...(authorization ? { authorization } : {}),
    },
    agent: false,
  });
  const deadline = setTimeout(() => client.destroy(), 5_000);
  const abort = () => client.destroy();
  const end = () => {
    if (!upgraded || signal?.reason !== COMPUTER_RETIRING) return abort();
    upstream?.unpipe(client);
    client.unpipe(upstream);
    closeRetiringViewer(client);
  };
  signal?.addEventListener("abort", end, { once: true });
  client.on("error", abort);
  client.once("close", () => {
    clearTimeout(deadline);
    signal?.removeEventListener("abort", end);
    upstream?.destroy();
    dial.destroy();
  });
  dial.on("error", abort);
  dial.on("response", (response) => {
    response.destroy();
    if (client.destroyed || upgraded) return;
    const status = response.statusCode === 404 ? "404 Not Found" : "502 Bad Gateway";
    client.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  });
  dial.on("upgrade", (response, socket, buffered) => {
    upstream = socket;
    socket.on("error", abort);
    socket.once("close", abort);
    const selected = response.headers["sec-websocket-protocol"];
    if (client.destroyed || response.statusCode !== 101 ||
        response.headers["sec-websocket-accept"] !== accept ||
        selected !== protocol) {
      socket.destroy();
      client.destroy();
      return;
    }
    const connect = () => {
      if (client.destroyed || socket.destroyed) return;
      clearTimeout(deadline);
      upgraded = true;
      client.write(handshake.response);
      if (buffered.length > 0) client.write(buffered);
      if (head.length > 0) socket.write(head);
      client.pipe(socket).pipe(client);
    };
    if (beforeConnect) void beforeConnect().then(connect).catch(abort);
    else connect();
  });
  dial.end();
}

/** Keep the upstream media type and fixed response headers. No redirects or cookies. */
export async function screenAsset(
  destination: URL,
  asset: string,
  options: { authorization?: string; signal?: AbortSignal } = {},
): Promise<Response> {
  const { authorization, signal } = options;
  const upstream = await fetch(destination, {
    redirect: "manual",
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000),
    ...(authorization ? { headers: { authorization } } : {}),
  });
  const headers = { "cache-control": "no-store, no-transform", "x-content-type-options": "nosniff" };
  if (!upstream.ok) {
    await upstream.body?.cancel();
    return new Response(null, { status: upstream.status === 404 ? 404 : 502, headers });
  }
  const type = asset === "embed.html" ? "text/html; charset=utf-8" : "text/javascript; charset=utf-8";
  return new Response(upstream.body, { headers: { ...headers, "content-type": type } });
}

export async function writeScreenResponse(out: ServerResponse, response: Response, extra?: Record<string, string>): Promise<void> {
  out.writeHead(response.status, { ...Object.fromEntries(response.headers), ...extra });
  if (response.body) await pipeline(Readable.fromWeb(response.body as unknown as import("node:stream/web").ReadableStream), out);
  else out.end();
}

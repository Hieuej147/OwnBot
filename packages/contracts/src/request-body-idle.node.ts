import type { IncomingMessage, Server } from "node:http";

/** A request body times out after this long without a byte. Large uploads have no total deadline. */
export const REQUEST_BODY_IDLE_MS = 5 * 60_000;

/** Replace the HTTP server's total request deadline with one that restarts whenever body bytes arrive. */
export function limitIdleRequestBodies(server: Server, idleMs = REQUEST_BODY_IDLE_MS): void {
  server.requestTimeout = 0;
  server.prependListener("request", (request: IncomingMessage) => {
    if (request.headers["content-length"] === undefined && request.headers["transfer-encoding"] === undefined) return;
    const { socket } = request;
    let received = socket.bytesRead;
    const timer = setInterval(() => {
      if (request.complete) { clearInterval(timer); return; }
      if (socket.bytesRead === received) request.destroy();
      received = socket.bytesRead;
    }, idleMs);
    timer.unref();
    request.once("close", () => clearInterval(timer));
  });
}

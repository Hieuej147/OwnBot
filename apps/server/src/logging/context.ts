import type { MiddlewareHandler } from "hono";
import { runWithLogContext } from "@ownbot/runner/logging/context.ts";
export { logEvent } from "@ownbot/runner/logging/logger.ts";
export { logContext, runWithLogContext } from "@ownbot/runner/logging/context.ts";

/** An x-request-id the server takes as the correlation id; any other value is replaced, never logged. */
const REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * Gives each request a correlation id: the client's x-request-id when it is a plain token, a new
 * UUID otherwise. Every line logged while the request (or a run it started) plays carries it, and
 * the response echoes it, error and SSE responses included.
 */
export function requestCorrelation(): MiddlewareHandler {
  return async (c, next) => {
    // Use a server ID on the sign-in endpoints so a misplaced credential cannot become a log field.
    const deviceSignIn = c.req.path.startsWith("/api/device-sign-in/") || c.req.path.startsWith("/api/me/devices/sign-in/")
      || c.req.path.startsWith("/api/desktop-session") || c.req.path === "/api/me/devices/web-session";
    const sent = deviceSignIn ? undefined : c.req.header("x-request-id");
    const correlationId = sent !== undefined && REQUEST_ID.test(sent) ? sent : crypto.randomUUID();
    await runWithLogContext({ correlationId }, next);
    // After next(): a route may return its own Response, which only then is c.res.
    c.header("x-request-id", correlationId);
  };
}

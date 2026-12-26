// Adapted from Rakazo (apps/api/src/routes/connections.ts), Apache-2.0. Modified by OwnBot contributors.
import { Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { z } from "zod";
import { BeginConnectBodySchema, BotConnectionCatalogSchema, BotConnectionGrantBodySchema, ConnectionCatalogSchema, ConnectionsResponseSchema, ConnectorIdSchema, type ConnectorId } from "@ownbot/contracts";
import { ConnectionError, type ConnectionService, connectionCallbackPath } from "../services/connections.ts";
import { parseBody, parseBotId } from "./bots.ts";

const STATE_COOKIE = "__Secure-ownbot_connect_state";
/** Lax: it comes with the top-level redirect back from the connector. The path keeps it from every other route. */
const cookieOptions = (connectorId: ConnectorId) => ({ path: connectionCallbackPath(connectorId), httpOnly: true, secure: true, sameSite: "Lax" } as const);

/**
 * The browser opens a connector's callback itself, in the tab the connect flow started (rakazo sends it
 * to its web page `/integrations/callback`). Success and every refusal end there, never on JSON, and
 * all refusals look the same.
 */
export const connectionCallbackPage = (status: "connected" | "failed") => `/integrations/callback?status=${status}`;
const CALLBACK_PATH = /^\/api\/connections\/[^/]+\/callback$/;
/** A request to a connector's callback, whose errors app.onError turns into the failed page. */
export const isConnectionCallback = (path: string) => CALLBACK_PATH.test(path);

const connectionIdSchema = z.string().uuid();

/** A malformed id names nothing: the same 404 as an unknown id or another user's. */
function parseConnectionId(raw: string | undefined): string {
  const parsed = connectionIdSchema.safeParse(raw);
  if (!parsed.success) throw new ConnectionError("not_found");
  return parsed.data.toLowerCase();
}

function parseConnectorId(raw: string | undefined): ConnectorId {
  const parsed = ConnectorIdSchema.safeParse(raw);
  if (!parsed.success) throw new ConnectionError("not_found");
  return parsed.data;
}

function requireBotId(raw: string | undefined): string {
  const botId = parseBotId(raw ?? "");
  if (!botId) throw new ConnectionError("not_found");
  return botId;
}

/**
 * /api/connections: the actor's connections through managed connectors and the connect flow
 * (adapted from rakazo connections.*). Start and callback routes respond only in verifier
 * mode; "check" answers only in reconcile mode (the service refuses the other).
 */
export function connectionRoutes(service: ConnectionService): Hono {
  const app = new Hono();

  app.get("/", async (c) => c.json(ConnectionsResponseSchema.parse(await service.list(c.get("actorId")))));

  /** The allowed apps with the connector's name and logo, for the catalog. */
  app.get("/catalog", async (c) => {
    const bot = c.req.query("botId");
    const signal = c.req.raw.signal;
    if (bot === undefined) return c.json(ConnectionCatalogSchema.parse({ apps: await service.catalog(signal) }));
    c.header("cache-control", "private, no-store");
    const apps = await service.catalogForBot(c.get("actorId"), requireBotId(bot), signal);
    return c.json(BotConnectionCatalogSchema.parse({ apps }));
  });

  app.post("/connect", async (c) => {
    const body = await parseBody(c, BeginConnectBodySchema);
    return c.json(await service.begin(c.get("actorId"), body, c.req.raw.signal), 201);
  });

  app.post("/connect/check", async (c) => {
    const body = await parseBody(c, BeginConnectBodySchema);
    return c.json(await service.check(c.get("actorId"), body, c.req.raw.signal));
  });

  app.get("/:connectionId/tools", async (c) => c.json(await service.tools(c.get("actorId"), parseConnectionId(c.req.param("connectionId")), c.req.raw.signal)));

  app.delete("/:connectionId", async (c) => {
    await service.revoke(c.get("actorId"), parseConnectionId(c.req.param("connectionId")), c.req.raw.signal);
    return c.body(null, 204);
  });

  // Opened by the browser on the public origin, the origin the verifier redirect comes back to: the cookie
  // set here is the only way the state returns, since the connector sends nothing of ours on that redirect.
  app.get("/:connectorId/connect/:state", async (c) => {
    const connectorId = parseConnectorId(c.req.param("connectorId"));
    const { state, redirectUrl, maxAgeSeconds } = await service.start(connectorId, c.get("actorId"), c.req.param("state"));
    setCookie(c, STATE_COOKIE, state, { ...cookieOptions(connectorId), maxAge: maxAgeSeconds });
    c.header("cache-control", "no-store");
    c.header("referrer-policy", "no-referrer");
    return c.redirect(redirectUrl, 302);
  });

  app.get("/:connectorId/callback", async (c) => {
    const connectorId = parseConnectorId(c.req.param("connectorId"));
    const state = getCookie(c, STATE_COOKIE);
    // Before anything can fail: a state is good for one callback, whatever comes of it.
    deleteCookie(c, STATE_COOKIE, cookieOptions(connectorId));
    c.header("cache-control", "no-store");
    c.header("referrer-policy", "no-referrer");
    await service.complete(connectorId, c.get("actorId"), state, c.req.query("session_uri"), c.req.raw.signal);
    return c.redirect(connectionCallbackPage("connected"), 302);
  });

  return app;
}

/** /api/bots/:botId/connection-grants: what one of the actor's bots may use of the actor's connections. */
export function botConnectionRoutes(service: ConnectionService): Hono {
  const app = new Hono();

  app.get("/", async (c) => {
    const botId = requireBotId(c.req.param("botId"));
    return c.json({ grants: await service.listGrants(c.get("actorId"), botId) });
  });

  app.put("/:connectionId", async (c) => {
    const botId = requireBotId(c.req.param("botId"));
    const connectionId = parseConnectionId(c.req.param("connectionId"));
    const body = await parseBody(c, BotConnectionGrantBodySchema);
    return c.json({ grant: await service.putGrant(c.get("actorId"), botId, connectionId, body) });
  });

  app.delete("/:connectionId", async (c) => {
    const botId = requireBotId(c.req.param("botId"));
    await service.removeGrant(c.get("actorId"), botId, parseConnectionId(c.req.param("connectionId")));
    return c.body(null, 204);
  });

  return app;
}

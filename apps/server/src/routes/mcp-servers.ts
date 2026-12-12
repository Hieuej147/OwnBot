import { Hono } from "hono";
import { z } from "zod";
import { BotMcpGrantBodySchema, ConnectMcpCredentialBodySchema, CreateMcpServerBodySchema, UpdateMcpServerBodySchema } from "@ownbot/contracts";
import { McpServerError, type McpServerService } from "../services/mcp-servers.ts";
import { parseBody, parseBotId } from "./bots.ts";

const serverIdSchema = z.string().uuid();

/** A malformed id names nothing: the same 404 as an unknown id or another user's. */
function parseServerId(raw: string | undefined): string {
  const parsed = serverIdSchema.safeParse(raw);
  if (!parsed.success) throw new McpServerError("not_found");
  return parsed.data.toLowerCase();
}

function requireBotId(raw: string | undefined): string {
  const botId = parseBotId(raw ?? "");
  if (!botId) throw new McpServerError("not_found");
  return botId;
}

/** /api/mcp-servers: the actor's MCP servers. */
export function mcpServerRoutes(service: McpServerService): Hono {
  const app = new Hono();

  app.get("/", async (c) => c.json({ servers: await service.list(c.get("actorId"), c.get("hostMember")) }));

  app.get("/credentials", async (c) => c.json({ connections: await service.listCredentials(c.get("actorId")) }));

  app.get("/:serverId/credential", async (c) => c.json(
    await service.credentialStatus(c.get("actorId"), parseServerId(c.req.param("serverId"))),
  ));

  app.put("/:serverId/credential", async (c) => {
    const serverId = parseServerId(c.req.param("serverId"));
    const body = await parseBody(c, ConnectMcpCredentialBodySchema);
    await service.connectCredential(c.get("actorId"), serverId, body);
    return c.body(null, 204);
  });

  app.delete("/:serverId/credential", async (c) => {
    await service.disconnectCredential(c.get("actorId"), parseServerId(c.req.param("serverId")));
    return c.body(null, 204);
  });

  app.get("/:serverId", async (c) => c.json({
    server: await service.get(c.get("actorId"), parseServerId(c.req.param("serverId")), c.get("hostMember")),
  }));

  app.post("/", async (c) => {
    const body = await parseBody(c, CreateMcpServerBodySchema);
    return c.json({ server: await service.create(c.get("actorId"), body) }, 201);
  });

  app.patch("/:serverId", async (c) => {
    const serverId = parseServerId(c.req.param("serverId"));
    const body = await parseBody(c, UpdateMcpServerBodySchema);
    return c.json({ server: await service.update(c.get("actorId"), serverId, body) });
  });

  app.delete("/:serverId", async (c) => {
    await service.remove(c.get("actorId"), parseServerId(c.req.param("serverId")));
    return c.body(null, 204);
  });

  // A server that does not answer is a result, not an error: the request itself worked.
  app.post("/:serverId/test", async (c) => {
    const serverId = parseServerId(c.req.param("serverId"));
    return c.json(await service.test(c.get("actorId"), serverId, c.req.raw.signal));
  });

  return app;
}

/** /api/bots/:botId/mcp-servers: what one of the actor's bots may use of the actor's servers. */
export function botMcpServerRoutes(service: McpServerService): Hono {
  const app = new Hono();

  app.get("/", async (c) => {
    const botId = requireBotId(c.req.param("botId"));
    return c.json({ grants: await service.listGrants(c.get("actorId"), botId, c.get("hostMember")) });
  });

  app.put("/:serverId", async (c) => {
    const botId = requireBotId(c.req.param("botId"));
    const serverId = parseServerId(c.req.param("serverId"));
    const body = await parseBody(c, BotMcpGrantBodySchema);
    return c.json({ grant: await service.putGrant(c.get("actorId"), botId, serverId, body) });
  });

  app.delete("/:serverId", async (c) => {
    const botId = requireBotId(c.req.param("botId"));
    await service.removeGrant(c.get("actorId"), botId, parseServerId(c.req.param("serverId")));
    return c.body(null, 204);
  });

  return app;
}

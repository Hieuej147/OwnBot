import { Hono } from "hono";
import { SandboxEgressBodySchema, WebAccessBodySchema } from "@ownbot/contracts";
import { SandboxEgressError, type SandboxEgressService } from "../services/sandbox-egress.ts";
import { parseBody, parseBotId } from "./bots.ts";

function requireBotId(raw: string | undefined): string {
  const botId = parseBotId(raw ?? "");
  // A malformed id names nothing: the same 404 as an unknown id or another user's.
  if (!botId) throw new SandboxEgressError("not_found");
  return botId;
}

/** /api/bots/:botId/sandbox/egress: the owner's sandbox network allowlist of one bot. */
export function sandboxEgressRoutes(service: SandboxEgressService): Hono {
  const app = new Hono();

  app.get("/", async (c) => c.json({ egress: await service.get(c.get("actorId"), requireBotId(c.req.param("botId"))) }));

  app.put("/", async (c) => {
    const botId = requireBotId(c.req.param("botId"));
    await service.requireOwned(c.get("actorId"), botId);
    const body = await parseBody(c, SandboxEgressBodySchema);
    return c.json({ egress: await service.put(c.get("actorId"), botId, body) });
  });

  app.patch("/", async (c) => {
    const botId = requireBotId(c.req.param("botId"));
    const userId = c.get("actorId");
    await service.requireOwned(userId, botId);
    const { webAccess } = await parseBody(c, WebAccessBodySchema);
    return c.json({ egress: await service.setWebAccess(userId, botId, webAccess) });
  });

  return app;
}

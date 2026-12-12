import { declaredLength, readBody, clientAddress } from "../http/ingress.ts";
import { Hono } from "hono";
import { z } from "zod";
import { HookProviderSchema } from "@ownbot/contracts";
import { RoutineHookError, type BotHookService } from "../services/routine-hooks.ts";

function ownedId(raw: string | undefined): string {
  const parsed = z.string().uuid().safeParse(raw);
  if (!parsed.success) throw new RoutineHookError("not_found");
  return parsed.data.toLowerCase();
}

/** Host managers' routes, behind the session: create and rotate the signing secret. */
export function botHookRoutes(service: BotHookService): Hono {
  const app = new Hono();
  const provider = (raw: string) => { const parsed = HookProviderSchema.safeParse(raw); if (!parsed.success) throw new RoutineHookError("not_found"); return parsed.data; };
  app.get("/", async (c) => c.json(await service.list(c.get("actorId"), ownedId(c.req.param("botId")))));
  app.post("/:provider/setup", async (c) => {
    const result = await service.setup(c.get("actorId"), ownedId(c.req.param("botId")), provider(c.req.param("provider")));
    c.header("cache-control", "no-store");
    return c.json(result, 201);
  });
  app.post("/:provider/rotate", async (c) => {
    const result = await service.rotate(c.get("actorId"), ownedId(c.req.param("botId")), provider(c.req.param("provider")));
    c.header("cache-control", "no-store");
    return c.json(result, 200);
  });
  app.delete("/:provider", async (c) => {
    await service.revoke(c.get("actorId"), ownedId(c.req.param("botId")), provider(c.req.param("provider")));
    return c.body(null, 204);
  });
  return app;
}

/**
 * A delivery: no session, the signature is the only credential. Mounted before the session
 * middleware. Size, then headers, clock, the client's failure budget and the routine, then the bounded
 * body and the signature; only a verified delivery meets the routine's rate limit.
 */
export function botHookDeliveryRoutes(service: BotHookService, provider: "webhook" | "github"): Hono {
  const app = new Hono();
  app.post("/", async (c) => {
    const declared = declaredLength(c.req.raw);
    const request = await service.preflight(c.req.param("botId"), provider, c.req.raw.headers, clientAddress(c));
    const body = await readBody(c.req.raw, declared);
    return c.json(await service.finish(request, body), 202);
  });
  return app;
}

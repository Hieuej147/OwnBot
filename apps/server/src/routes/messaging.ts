import { Hono } from "hono";
import { z } from "zod";
import { MessagingBindingBodySchema, MessagingCredentialSchema, MessagingProviderSchema } from "@ownbot/contracts";
import { declaredLength, readBody, clientAddress } from "../http/ingress.ts";
import { RoutineHookError } from "../services/routine-hooks.ts";
import type { MessagingService } from "../services/messaging.ts";
import { parseBody } from "./bots.ts";

const id = (value: string) => { const parsed = z.string().uuid().safeParse(value); if (!parsed.success) throw new RoutineHookError("not_found"); return parsed.data.toLowerCase(); };
const provider = (value: string) => { const parsed = MessagingProviderSchema.safeParse(value); if (!parsed.success) throw new RoutineHookError("not_found"); return parsed.data; };
export function messagingRoutes(service: MessagingService): Hono {
  const app = new Hono();
  app.get("/integrations", async (c) => c.json(await service.list(c.get("actorId"), id(c.req.param("botId")!))));
  for (const operation of ["setup", "rotate"] as const) app.post(`/integrations/:provider/${operation}`, async (c) => {
    const botId = id(c.req.param("botId")!);
    const selected = provider(c.req.param("provider")!);
    const body = await parseBody(c, MessagingCredentialSchema);
    if (body.provider !== selected) throw new RoutineHookError("not_found");
    c.header("cache-control", "no-store");
    return c.json(await service.configure(c.get("actorId"), botId, body, operation === "rotate"));
  });
  app.delete("/integrations/:provider", async (c) => { await service.revoke(c.get("actorId"), id(c.req.param("botId")!), provider(c.req.param("provider")!)); return c.body(null, 204); });
  app.get("/bindings", async (c) => c.json(await service.bindings(c.get("actorId"), id(c.req.param("botId")!))));
  app.post("/bindings", async (c) => c.json(await service.allow(c.get("actorId"), id(c.req.param("botId")!), await parseBody(c, MessagingBindingBodySchema)), 201));
  app.delete("/bindings/:id", async (c) => { await service.revokeBinding(c.get("actorId"), id(c.req.param("botId")!), id(c.req.param("id"))); return c.body(null, 204); });
  app.get("/bindings/:bindingId/memories", async (c) => {
    return c.json(await service.listMemories(c.get("actorId"), id(c.req.param("botId")!), id(c.req.param("bindingId"))));
  });
  app.delete("/bindings/:bindingId/memories/:memoryId", async (c) => {
    await service.deleteMemory(c.get("actorId"), id(c.req.param("botId")!), id(c.req.param("bindingId")), id(c.req.param("memoryId")));
    return c.body(null, 204);
  });
  app.get("/deliveries", async (c) => c.json(await service.deliveries(c.get("actorId"), id(c.req.param("botId")!))));
  return app;
}
export function messagingIngressRoutes(service: MessagingService): Hono {
  const app = new Hono();
  app.post("/:provider/:integrationId", async (c) => {
    const length = declaredLength(c.req.raw);
    const selected = MessagingProviderSchema.safeParse(c.req.param("provider"));
    if (!selected.success) throw new RoutineHookError("unauthorized");
    const request = await service.preflight(c.req.param("integrationId"), selected.data, clientAddress(c));
    return c.json(await service.receive(request, c.req.raw.headers, await readBody(c.req.raw, length)));
  });
  return app;
}

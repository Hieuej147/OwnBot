import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { ProviderCommandSchema, ProviderIdSchema, ProviderUpdatePreferenceSchema } from "@ownbot/contracts";
import { requireAdmin } from "./admin-guard.ts";
import { RequestError } from "../http/errors.ts";
import { AuthRequestError } from "../auth/errors.ts";
import type { ProviderSettingsService } from "../services/provider-settings.ts";
import { parseBody } from "./bots.ts";

export function providerSettingsRoutes(service: ProviderSettingsService): Hono {
  const app = new Hono();
  app.use("*", async (c, next) => {
    requireAdmin(c);
    c.header("Cache-Control", "no-store");
    await next();
  });
  app.get("/", async (c) => {
    const result = await service.list();
    if (c.get("actor").role === "owner") return c.json(result);
    return c.json({ providers: result.providers });
  });
  app.patch("/preferences", bodyLimit({ maxSize: 8192, onError: () => { throw new RequestError("invalid_body"); } }), async (c) => {
    if (c.get("actor").role !== "owner") throw new AuthRequestError("forbidden");
    return c.json(await service.configureUpdates(await parseBody(c, ProviderUpdatePreferenceSchema)));
  });
  app.get("/:id/models", async (c) => {
    const id = ProviderIdSchema.safeParse(c.req.param("id"));
    if (!id.success) throw new RequestError("not_found");
    return c.json(await service.models(id.data));
  });
  app.post("/:id", bodyLimit({ maxSize: 8192, onError: () => { throw new RequestError("invalid_body"); } }), async (c) => {
    const id = ProviderIdSchema.safeParse(c.req.param("id"));
    if (!id.success) throw new RequestError("not_found");
    const command = await parseBody(c, ProviderCommandSchema);
    if (c.get("actor").role !== "owner" && (service.ownerCredentialManaged(id.data) ||
      (command.action !== "connect" && command.action !== "answer" && command.action !== "disconnect" && command.action !== "key"))) {
      throw new AuthRequestError("forbidden");
    }
    return c.json(await service.command(id.data, command));
  });
  return app;
}

import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { ProviderCommandSchema, ProviderIdSchema, ProviderNativeToolPreferenceSchema, ProviderUpdatePreferenceSchema, type ProviderId, type ProviderNativeToolMode } from "@ownbot/contracts";
import { requireAdmin } from "./admin-guard.ts";
import { RequestError } from "../http/errors.ts";
import { AuthRequestError } from "../auth/errors.ts";
import type { ProviderSettingsService } from "../services/provider-settings.ts";
import { parseBody } from "./bots.ts";

export function providerSettingsRoutes(service: ProviderSettingsService, nativeTools?: {
  list: () => Promise<Partial<Record<ProviderId, ProviderNativeToolMode>>>;
  save: (id: ProviderId, mode: ProviderNativeToolMode) => Promise<void>;
}): Hono {
  const app = new Hono();
  app.use("*", async (c, next) => {
    requireAdmin(c);
    c.header("Cache-Control", "no-store");
    await next();
  });
  app.get("/", async (c) => {
    const result = await service.list(c.get("hostOwnerId"));
    if (c.get("actor").role === "owner") {
      return c.json(nativeTools ? { ...result, nativeTools: await nativeTools.list() } : result);
    }
    return c.json({ providers: result.providers });
  });
  app.patch("/preferences", bodyLimit({ maxSize: 8192, onError: () => { throw new RequestError("invalid_body"); } }), async (c) => {
    if (c.get("actor").role !== "owner") throw new AuthRequestError("forbidden");
    return c.json(await service.configureUpdates(await parseBody(c, ProviderUpdatePreferenceSchema)));
  });
  app.patch("/:id/native-tools", bodyLimit({ maxSize: 8192, onError: () => { throw new RequestError("invalid_body"); } }), async (c) => {
    if (c.get("actor").role !== "owner") throw new AuthRequestError("forbidden");
    const id = ProviderIdSchema.safeParse(c.req.param("id"));
    if (!id.success || !nativeTools) throw new RequestError("not_found");
    const preference = await parseBody(c, ProviderNativeToolPreferenceSchema);
    await nativeTools.save(id.data, preference.nativeTools);
    return c.json(preference);
  });
  app.get("/:id/models", async (c) => {
    const id = ProviderIdSchema.safeParse(c.req.param("id"));
    if (!id.success) throw new RequestError("not_found");
    return c.json(await service.models(id.data, c.get("hostOwnerId")));
  });
  app.post("/:id", bodyLimit({ maxSize: 8192, onError: () => { throw new RequestError("invalid_body"); } }), async (c) => {
    const id = ProviderIdSchema.safeParse(c.req.param("id"));
    if (!id.success) throw new RequestError("not_found");
    const command = await parseBody(c, ProviderCommandSchema);
    if (c.get("actor").role !== "owner" && (service.ownerCredentialManaged(id.data) ||
      (command.action !== "connect" && command.action !== "answer" && command.action !== "disconnect" && command.action !== "key"))) {
      throw new AuthRequestError("forbidden");
    }
    return c.json(await service.command(id.data, command, c.get("hostOwnerId")));
  });
  return app;
}

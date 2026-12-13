import { Hono, type Context } from "hono";
import { SecretStoreError } from "@ownbot/adapters";
import { AnswerSecretBodySchema, RemoveMcpSecretSchema, VaultApiKeyUpdateSchema } from "@ownbot/contracts";
import type { z } from "zod";
import { RequestError } from "../http/errors.ts";
import { limitRequestBody } from "../http/request-body-limit.ts";
import { requestOrigin } from "../auth/app-auth.ts";
import { reachOf } from "../auth/settings.ts";
import type { VaultService } from "../services/vault.ts";
import { parseBotId } from "./bots.ts";

function vaultId(raw: string) {
  const id = parseBotId(raw);
  if (!id) throw new SecretStoreError("not_found");
  return id;
}

async function protectedBody<T>(c: Context, schema: z.ZodType<T>): Promise<T> {
  c.req.raw = await limitRequestBody(c.req.raw, 32 * 1024);
  const raw = await c.req.json().catch(() => { throw new RequestError("invalid_json"); });
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new RequestError("invalid_body");
  return parsed.data;
}

function requireProtectedTransport(c: Context, publicUrl: string | undefined) {
  const origin = c.get("credential") === "device" ? publicUrl : requestOrigin(c.req.raw.headers) ?? c.req.url;
  if (!origin || (!origin.startsWith("https:") && reachOf(origin) !== "loopback")) throw new RequestError("protected_transport_required");
}

export function vaultRoutes(vault: VaultService, publicUrl: string | undefined): Hono {
  const app = new Hono();
  app.get("/", async (c) => {
    c.header("cache-control", "no-store");
    return c.json(await vault.list(c.get("actorId")));
  });
  app.get("/requests", async (c) => {
    c.header("cache-control", "no-store");
    return c.json(await vault.requests(c.get("actorId")));
  });
  app.post("/requests/:interruptId/answer", async (c) => {
    c.header("cache-control", "no-store");
    const userId = c.get("actorId");
    const id = vaultId(c.req.param("interruptId"));
    await vault.requireRequest(userId, id);
    requireProtectedTransport(c, publicUrl);
    await vault.answer(userId, id, await protectedBody(c, AnswerSecretBodySchema));
    return c.body(null, 204);
  });
  app.patch("/keys/:id", async (c) => {
    c.header("cache-control", "no-store");
    const userId = c.get("actorId");
    const id = vaultId(c.req.param("id"));
    await vault.requireKey(userId, id);
    requireProtectedTransport(c, publicUrl);
    await vault.update(userId, id, await protectedBody(c, VaultApiKeyUpdateSchema));
    return c.body(null, 204);
  });
  app.delete("/keys/:id", async (c) => {
    await vault.remove(c.get("actorId"), vaultId(c.req.param("id")));
    return c.body(null, 204);
  });
  app.post("/mcp-secrets/:id/remove", async (c) => {
    const id = vaultId(c.req.param("id"));
    const { serverIds } = await protectedBody(c, RemoveMcpSecretSchema);
    await vault.removeMcp(c.get("actorId"), id, serverIds);
    return c.body(null, 204);
  });
  return app;
}

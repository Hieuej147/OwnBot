import { Hono } from "hono";
import { z } from "zod";
import { SecretStoreError } from "@ownbot/adapters";
import { CreateSecretBodySchema, RotateSecretBodySchema } from "@ownbot/contracts";
import type { SecretService } from "@ownbot/runner/services/secrets.ts";
import { parseBody } from "./bots.ts";

const secretIdSchema = z.string().uuid();

/** A malformed id names nothing: the same 404 as an unknown id or another user's. */
function parseSecretId(raw: string | undefined): string {
  const parsed = secretIdSchema.safeParse(raw);
  if (!parsed.success) throw new SecretStoreError("not_found");
  return parsed.data.toLowerCase();
}

/** /api/secrets: the actor's secrets, by metadata. No route returns a value. */
export function secretRoutes(service: SecretService): Hono {
  const app = new Hono();

  app.get("/", async (c) => c.json({ secrets: await service.list(c.get("actorId")) }));

  app.post("/", async (c) => {
    const body = await parseBody(c, CreateSecretBodySchema);
    return c.json({ secret: await service.create(c.get("actorId"), body) }, 201);
  });

  app.put("/:secretId", async (c) => {
    const secretId = parseSecretId(c.req.param("secretId"));
    const body = await parseBody(c, RotateSecretBodySchema);
    return c.json({ secret: await service.rotate(c.get("actorId"), secretId, body) });
  });

  app.delete("/:secretId", async (c) => {
    await service.remove(c.get("actorId"), parseSecretId(c.req.param("secretId")));
    return c.body(null, 204);
  });

  return app;
}

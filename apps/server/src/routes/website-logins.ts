import { SecretStoreError } from "@ownbot/adapters";
import { WebsiteLoginIdSchema, WebsiteLoginInputSchema, WebsiteLoginUpdateSchema } from "@ownbot/contracts";
import type { WebsiteLoginStore } from "@ownbot/runner/services/website-logins.ts";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { RequestError } from "../http/errors.ts";
import { parseBody, parseBotId } from "./bots.ts";

export function websiteLoginRoutes(store: WebsiteLoginStore): Hono {
  const app = new Hono();
  const scope = (c: Context) => {
    const botId = parseBotId(c.req.param("botId") ?? "");
    if (!botId) throw new SecretStoreError("not_found");
    return { userId: c.get("actorId"), botId };
  };
  const loginScope = (c: Context) => {
    const id = WebsiteLoginIdSchema.safeParse(c.req.param("loginId"));
    if (!id.success) throw new SecretStoreError("not_found");
    return { ...scope(c), id: id.data.toLowerCase() };
  };
  const limit = bodyLimit({ maxSize: 64 * 1024, onError: () => { throw new RequestError("invalid_body"); } });
  app.use("*", async (c, next) => {
    c.header("cache-control", "no-store");
    await next();
  });
  app.get("/", async (c) => c.json({ logins: await store.list(scope(c)) }));
  app.get("/:loginId", async (c) => c.json({ login: await store.get(loginScope(c)) }));
  app.post("/", async (c, next) => { await store.requireBot(scope(c)); await next(); }, limit, async (c) => {
    return c.json({ login: await store.create(scope(c), await parseBody(c, WebsiteLoginInputSchema)) }, 201);
  });
  app.put("/:loginId", async (c, next) => { await store.get(loginScope(c)); await next(); }, limit, async (c) => {
    return c.json({ login: await store.rotate(loginScope(c), await parseBody(c, WebsiteLoginUpdateSchema)) });
  });
  app.delete("/:loginId", async (c) => {
    await store.remove(loginScope(c));
    return c.body(null, 204);
  });
  return app;
}

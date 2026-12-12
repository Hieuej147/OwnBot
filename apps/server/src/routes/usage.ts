import { Hono } from "hono";
import { UsageQuerySchema } from "@ownbot/contracts";
import type { UsageService } from "../services/usage.ts";
import { RequestError } from "../http/errors.ts";

export { USAGE_MAX_RANGE_DAYS, USAGE_DEFAULT_RANGE_DAYS } from "@ownbot/contracts";

export function usageRoutes(service: UsageService): Hono {
  const app = new Hono();
  app.get("/", async (c) => {
    const query = UsageQuerySchema.safeParse(c.req.queries());
    if (!query.success) throw new RequestError("invalid_query");
    return c.json(await service.summarize(c.get("actorId"), query.data));
  });
  return app;
}

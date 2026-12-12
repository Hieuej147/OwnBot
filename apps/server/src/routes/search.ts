import { Hono } from "hono";
import { SearchRequestSchema } from "@ownbot/contracts";
import type { SearchService } from "../services/search.ts";
import { RequestError } from "../http/errors.ts";

export { SEARCH_QUERY_MAX_LENGTH } from "@ownbot/contracts";

/**
 * Mounted at /api/search. Searches the actor's own non-archived threads across all bots; results
 * are messages, newest first. The snippet is plain-text segments, never markup.
 */
export function searchRoutes(service: SearchService): Hono {
  const app = new Hono();

  app.get("/", async (c) => {
    const params = c.req.queries();
    const parsed = SearchRequestSchema.safeParse(Object.fromEntries(
      Object.entries(params).map(([key, values]) => [key, values.length === 1 ? values[0] : values]),
    ));
    if (!parsed.success) throw new RequestError("invalid_query");

    return c.json(await service.search(c.get("actorId"), parsed.data));
  });

  return app;
}

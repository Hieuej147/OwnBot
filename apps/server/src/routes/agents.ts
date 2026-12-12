import { Hono } from "hono";
import type { RunStream } from "../http/stream-limits.ts";
import type { RunRequestService } from "../services/run-requests.ts";

export function agentRoutes(service: RunRequestService, stream: RunStream): Hono {
  const app = new Hono();
  app.post("/:botId/runs", (c) => stream(c, (reserve) =>
    service.submit(c.get("actorId"), c.req.param("botId"), () => c.req.json(), reserve)));
  return app;
}

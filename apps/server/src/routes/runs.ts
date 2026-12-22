import { Hono } from "hono";
import { StopRunResponseSchema } from "@ownbot/contracts";
import type { RunStream } from "../http/stream-limits.ts";
import type { RunRequestService } from "../services/run-requests.ts";

export function runRoutes(service: RunRequestService, stream: RunStream): Hono {
  const app = new Hono();
  app.post("/:threadId/runs/:runId/stop", async (c) => {
    await service.stop(c.get("actorId"), c.req.param("threadId"), c.req.param("runId"));
    return c.json(StopRunResponseSchema.parse({ status: "stopping" }), 202);
  });
  app.get("/:id/events", (c) => stream(c, (reserve) => {
    const after = c.req.query("after");
    const lastEventId = c.req.header("last-event-id");
    return service.connect(c.get("actorId"), c.req.param("id"), after ?? lastEventId, c.req.query("runId"),
      reserve, after === undefined && lastEventId !== undefined);
  }));
  return app;
}

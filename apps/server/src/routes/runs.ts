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
  app.get("/:id/events", (c) => stream(c, (reserve) => service.connect(
    c.get("actorId"), c.req.param("id"), c.req.query("after") ?? c.req.header("last-event-id"), c.req.query("runId"), reserve,
  )));
  return app;
}

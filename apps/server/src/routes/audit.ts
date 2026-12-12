import { Hono } from "hono";
import { AuditExportQuerySchema, AuditQuerySchema } from "@ownbot/contracts";
import { RequestError } from "../http/errors.ts";
import type { AuditService } from "../services/audit.ts";
import { csvResponse } from "./route-helpers.ts";

/** /api/audit: the signed-in person's own trail, and its CSV. */
export function auditRoutes(service: AuditService): Hono {
  const app = new Hono();
  app.get("/", async (c) => {
    const query = AuditQuerySchema.safeParse(c.req.queries());
    if (!query.success) throw new RequestError("invalid_query");
    return c.json(await service.list(c.get("actorId"), query.data));
  });
  app.get("/export", async (c) => {
    const query = AuditExportQuerySchema.safeParse(c.req.queries());
    if (!query.success) throw new RequestError("invalid_query");
    return csvResponse(c, "audit.csv", await service.export(c.get("actorId"), query.data));
  });
  return app;
}

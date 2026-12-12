import { Hono } from "hono";
import type { HealthService } from "../services/health.ts";

export { HEALTH_DB_TIMEOUT_MS } from "../services/health.ts";

export function healthRoutes(service: HealthService): Hono {
  const app = new Hono();

  app.get("/", async (c) => {
    const up = await service.check();
    return up
      ? c.json({ status: "ok", db: "ok" })
      : c.json({ status: "error", db: "down" }, 503);
  });

  return app;
}

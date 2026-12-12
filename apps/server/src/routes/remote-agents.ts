import { Hono } from "hono";
import { RemoteAgentTestBodySchema } from "@ownbot/contracts";
import type { createRemoteAgentTestService } from "../services/remote-agent-test.ts";
import { parseBody } from "./bots.ts";

/** POST /test: the bot form's connection test. Members never reach it (not in MEMBER_ROUTES). */
export function remoteAgentRoutes(service: ReturnType<typeof createRemoteAgentTestService>): Hono {
  const app = new Hono();
  app.post("/test", async (c) => {
    const body = await parseBody(c, RemoteAgentTestBodySchema);
    c.header("Cache-Control", "no-store");
    return c.json(await service.test(c.get("actorId"), body));
  });
  return app;
}

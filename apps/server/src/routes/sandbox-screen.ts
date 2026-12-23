import { ComputerActivitySchema, ComputerLifecycleActionSchema, ComputerMaintenanceSchema, ComputerPanelStatusSchema, ComputerScreenStatusSchema, PendingTakeoversSchema, SCREEN_CAPABILITY_HEADER, ScreenActionSchema, ScreenRenewBodySchema, ScreenTakeoverAnswerSchema } from "@ownbot/contracts";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { Context } from "hono";
import { SandboxScreenError, type SandboxScreenService } from "../services/sandbox-screen.ts";
import { parseBotId } from "./bots.ts";

const privateHeaders = { "cache-control": "no-store", "referrer-policy": "no-referrer" };

function scope(c: Context) {
  const botId = parseBotId(c.req.param("botId") ?? "");
  if (!botId) throw new SandboxScreenError("not_found");
  return { userId: c.get("actorId"), botId };
}

export function sandboxScreenRoutes(service: SandboxScreenService): Hono {
  const app = new Hono();
  app.get("/status", async (c) => {
    const owner = scope(c);
    if (c.req.query("desktop") === "1") {
      return c.json(ComputerScreenStatusSchema.parse(await service.screenStatus(owner)), 200, privateHeaders);
    }
    return c.json(ComputerPanelStatusSchema.parse(await service.status(owner)), 200, privateHeaders);
  });
  for (const action of ComputerLifecycleActionSchema.options) {
    app.post(`/${action}`, async (c) =>
      c.json(ComputerPanelStatusSchema.parse(await service.lifecycle(scope(c), action)), 200, privateHeaders));
  }
  app.post("/prewarm", async (c) => {
    await service.prewarm(scope(c));
    return c.body(null, 202, privateHeaders);
  });
  app.post("/renew", async (c) => {
    const owner = scope(c);
    const body = ScreenRenewBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) throw new SandboxScreenError("not_found");
    return c.json(await service.renew(owner, body.data.capability), 200, privateHeaders);
  });
  app.post("/screenshot", (c) => service.screenshot(scope(c), c.req.header(SCREEN_CAPABILITY_HEADER) ?? "", c.req.raw.signal));
  for (const action of ScreenActionSchema.options) {
    app.post(`/${action}`, async (c) => {
      const owner = scope(c);
      const ifAttached = c.req.query("ifAttached");
      if (ifAttached !== undefined) {
        if (action !== "view" || ifAttached !== "1") throw new SandboxScreenError("not_found");
        return c.json(await service.viewIfAttached(owner), 200, privateHeaders);
      }
      let takeoverId: string | undefined;
      if (action === "done" || action === "skip") {
        const parsed = ScreenTakeoverAnswerSchema.safeParse(await c.req.json().catch(() => null));
        if (!parsed.success) throw new SandboxScreenError("not_found");
        takeoverId = parsed.data.takeoverId;
      }
      return c.json(await service.session(owner, action, takeoverId), 200, privateHeaders);
    });
  }
  return app;
}

export function sandboxTakeoverRoutes(service: SandboxScreenService): Hono {
  return new Hono().get("/", async (c) => c.json(
    PendingTakeoversSchema.parse(await service.pendingTakeovers(c.get("actorId"))), 200, privateHeaders,
  ));
}

export function sandboxOwnerRoutes(service: SandboxScreenService): Hono {
  const app = new Hono();
  app.post("/terminal", async (c) => c.json(await service.terminal(scope(c)), 200, privateHeaders));
  app.get("/files", async (c) =>
    c.json(await service.listFiles(scope(c), c.req.query("path") ?? ".", c.req.raw.signal), 200, privateHeaders));
  app.get("/files/download", (c) => service.downloadFile(scope(c), c.req.query("path") ?? "", c.req.raw.signal, c.req.query("preview") === "1"));
  app.post("/files/upload", async (c) => {
    await service.uploadFile(scope(c), c.req.header(SCREEN_CAPABILITY_HEADER) ?? "", c.req.query("path") ?? "", c.req.raw);
    return c.body(null, 204, privateHeaders);
  });
  app.get("/activity", async (c) => c.json(ComputerActivitySchema.parse(await service.activity(scope(c))), 200, privateHeaders));
  app.get("/workspace-revisions", async (c) => c.json(await service.workspaceRevisions(scope(c), c.req.raw.signal), 200, privateHeaders));
  app.post("/maintenance", bodyLimit({
    maxSize: 1024, onError: () => { throw new SandboxScreenError("not_found"); },
  }), async (c) => {
    const owner = scope(c);
    const operation = ComputerMaintenanceSchema.safeParse(await c.req.json().catch(() => null));
    if (!operation.success) throw new SandboxScreenError("not_found");
    return c.json(ComputerPanelStatusSchema.parse(await service.maintain(owner, operation.data)), 200, privateHeaders);
  });
  return app;
}

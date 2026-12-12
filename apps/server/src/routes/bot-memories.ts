import { CreateBotMemoryBodySchema, UpdateBotMemoryBodySchema } from "@ownbot/contracts";
import { type Context, Hono } from "hono";
import { BotMemoryError, type BotMemoryService } from "../services/bot-memories.ts";
import { parseBody, parseBotId } from "./bots.ts";

/** A uuid from the path; a malformed one names nothing (masked 404). */
function pathId(c: Context, name: string): string {
  const id = parseBotId(c.req.param(name) ?? "");
  if (!id) throw new BotMemoryError("not_found");
  return id;
}

export function botMemoryRoutes(service: BotMemoryService): Hono {
  const app = new Hono();
  app.get("/", async (c) => c.json(await service.list(c.get("actorId"), pathId(c, "botId"))));
  app.post("/", async (c) => {
    const botId = pathId(c, "botId");
    await service.writable(c.get("actorId"), botId);
    return c.json(await service.create(c.get("actorId"), botId, await parseBody(c, CreateBotMemoryBodySchema)), 201);
  });
  app.patch("/:memoryId", async (c) => {
    const botId = pathId(c, "botId");
    const memoryId = pathId(c, "memoryId");
    await service.writable(c.get("actorId"), botId);
    return c.json(await service.update(c.get("actorId"), botId, memoryId, await parseBody(c, UpdateBotMemoryBodySchema)));
  });
  app.delete("/:memoryId", async (c) => {
    await service.remove(c.get("actorId"), pathId(c, "botId"), pathId(c, "memoryId"));
    return c.body(null, 204);
  });
  app.delete("/", async (c) => {
    await service.clear(c.get("actorId"), pathId(c, "botId"));
    return c.body(null, 204);
  });
  return app;
}

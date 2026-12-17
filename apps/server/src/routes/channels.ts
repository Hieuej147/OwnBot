import { Hono } from "hono";
import {
  AssignChannelTaskBodySchema, ChannelHistoryQuerySchema, ChannelIdSchema, ChannelListQuerySchema, ChannelTaskListQuerySchema, CreateChannelBodySchema,
  CreateChannelMemoryBodySchema, PostChannelNoteBodySchema, ResumeChannelTaskBodySchema, SendChannelMessageBodySchema, UpdateChannelBodySchema,
  ChannelReadPositionSchema, ReadThroughBodySchema, UnreadChannelCountSchema,
} from "@ownbot/contracts";
import { ChannelError, type ChannelService } from "@ownbot/runner/services/channels.ts";
import { RequestError } from "../http/errors.ts";
import { parseBody, parseBotId } from "./bots.ts";

function channelId(raw: string | undefined): string {
  const parsed = ChannelIdSchema.safeParse(raw ?? "");
  if (!parsed.success) throw new ChannelError("not_found");
  return parsed.data.toLowerCase();
}
function botId(raw: string | undefined): string {
  const id = parseBotId(raw ?? "");
  if (!id) throw new ChannelError("not_found");
  return id;
}

/** Group channels of the signed-in person. The author of a post is always that person, never a body field. */
export function channelRoutes(service: ChannelService): Hono {
  const app = new Hono();
  app.get("/", async (c) => {
    const query = ChannelListQuerySchema.safeParse(c.req.query());
    if (!query.success) throw new RequestError("invalid_query");
    return c.json(await service.list(c.get("actorId"), query.data));
  });
  app.post("/", async (c) => {
    const body = await parseBody(c, CreateChannelBodySchema);
    return c.json(await service.create(c.get("actorId"), body.name, body.isolated ?? false), 201);
  });
  app.get("/execution-threads/:threadId", async (c) => {
    const id = ChannelIdSchema.safeParse(c.req.param("threadId"));
    return c.json(id.success ? await service.executionThread(c.get("actorId"), id.data.toLowerCase()) : null);
  });
  app.get("/unread-count", async (c) => c.json(UnreadChannelCountSchema.parse(await service.unreadCount(c.get("actorId")))));
  app.get("/:id", async (c) => c.json(await service.get(c.get("actorId"), channelId(c.req.param("id")))));
  app.get("/:id/read-state", async (c) => c.json(ChannelReadPositionSchema.parse(
    await service.readPosition(c.get("actorId"), channelId(c.req.param("id"))),
  )));
  app.post("/:id/read-state", async (c) => {
    const id = channelId(c.req.param("id"));
    const userId = c.get("actorId");
    const body = await parseBody(c, ReadThroughBodySchema).catch(async (error: unknown) => {
      await service.readPosition(userId, id);
      throw error;
    });
    const result = await service.readState(userId, id, body.seq);
    if (result === "past_end") throw new RequestError("invalid_body");
    return c.json(ChannelReadPositionSchema.parse(result));
  });
  app.patch("/:id", async (c) => {
    const id = channelId(c.req.param("id"));
    const body = await parseBody(c, UpdateChannelBodySchema);
    return c.json(await service.update(c.get("actorId"), id, { ...body, ...(body.leadBotId ? { leadBotId: botId(body.leadBotId) } : {}) }));
  });
  app.put("/:id/members/:botId", async (c) => c.json(await service.addMember(c.get("actorId"), channelId(c.req.param("id")), botId(c.req.param("botId")))));
  app.delete("/:id/members/:botId", async (c) => {
    await service.removeMember(c.get("actorId"), channelId(c.req.param("id")), botId(c.req.param("botId")));
    return c.body(null, 204);
  });
  app.get("/:id/memories", async (c) => c.json(await service.listMemories(c.get("actorId"), channelId(c.req.param("id")))));
  app.post("/:id/memories", async (c) => {
    const id = channelId(c.req.param("id"));
    const body = await parseBody(c, CreateChannelMemoryBodySchema);
    const { memory, created } = await service.addMemory(c.get("actorId"), id, body.text);
    return c.json(memory, created ? 201 : 200);
  });
  // The person resets the group's context: members read only what comes after.
  app.post("/:id/reset", async (c) => {
    await service.resetContext(c.get("actorId"), channelId(c.req.param("id")));
    return c.body(null, 204);
  });
  app.delete("/:id/memories/:memoryId", async (c) => {
    await service.deleteMemory(c.get("actorId"), channelId(c.req.param("id")), channelId(c.req.param("memoryId")));
    return c.body(null, 204);
  });
  app.get("/:id/messages", async (c) => {
    const id = channelId(c.req.param("id"));
    const query = ChannelHistoryQuerySchema.safeParse(c.req.query());
    if (!query.success) throw new RequestError("invalid_query");
    return c.json(await service.history({ kind: "person", userId: c.get("actorId") }, id, query.data));
  });
  app.get("/:id/messages/:messageId", async (c) => c.json(await service.message(
    c.get("actorId"), channelId(c.req.param("id")), channelId(c.req.param("messageId")),
  )));
  app.post("/:id/messages", async (c) => {
    const id = channelId(c.req.param("id"));
    const body = await parseBody(c, PostChannelNoteBodySchema);
    return c.json(await service.postNote({ kind: "person", userId: c.get("actorId") }, id, body.text), 201);
  });
  // The one composer: the server reads whom the message asks and routes the rest (mentions, reply, lead).
  app.post("/:id/send", async (c) => {
    const id = channelId(c.req.param("id"));
    const body = await parseBody(c, SendChannelMessageBodySchema);
    const { result, created } = await service.send(c.get("actorId"), id, body);
    return c.json(result, created ? 201 : 200);
  });
  // A request to one member bot; postNote above never runs a bot.
  app.post("/:id/tasks", async (c) => {
    const id = channelId(c.req.param("id"));
    const body = await parseBody(c, AssignChannelTaskBodySchema);
    const { task, created } = await service.assignTask(c.get("actorId"), id, { ...body, recipientBotId: botId(body.recipientBotId) });
    return c.json(task, created ? 201 : 200);
  });
  app.get("/:id/tasks", async (c) => {
    const id = channelId(c.req.param("id"));
    const query = ChannelTaskListQuerySchema.safeParse(c.req.query());
    if (!query.success) throw new RequestError("invalid_query");
    return c.json(query.data.state === "open" ? await service.listOpenTasks(c.get("actorId"), id) : await service.listStoppedTasks(c.get("actorId"), id));
  });
  app.get("/:id/tasks/:taskId", async (c) => c.json(await service.getTask(c.get("actorId"), channelId(c.req.param("id")), channelId(c.req.param("taskId")))));
  app.get("/:id/waiting", async (c) => c.json(await service.waiting(c.get("actorId"), channelId(c.req.param("id")))));
  app.post("/:id/tasks/:taskId/resume", async (c) => {
    const body = await parseBody(c, ResumeChannelTaskBodySchema);
    return c.json(await service.resumeTask(c.get("actorId"), channelId(c.req.param("id")), channelId(c.req.param("taskId")), body.recipientBotId ? botId(body.recipientBotId) : null));
  });
  app.post("/:id/tasks/:taskId/cancel", async (c) => c.json(await service.cancelStoppedTask(c.get("actorId"), channelId(c.req.param("id")), channelId(c.req.param("taskId")))));
  app.post("/:id/tasks/:taskId/stop", async (c) => c.json(await service.stopTask(c.get("actorId"), channelId(c.req.param("id")), channelId(c.req.param("taskId")))));
  return app;
}

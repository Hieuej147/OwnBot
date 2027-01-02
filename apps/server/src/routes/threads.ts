import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import {
  A2UI_ACTION_MAX_BYTES, A2uiActionRequestSchema, A2uiActionResponseSchema,
  EditChatMessageSchema, EnqueueChatMessageSchema, RunIdSchema,
  ThreadIdSchema, MessageIdSchema, CreateThreadBodySchema, RenameThreadBodySchema,
  ClearThreadContextResponseSchema, CompactThreadResponseSchema,
  ThreadReadPositionSchema, ThreadReadStateBodySchema,
  AddReactionBodySchema, ReactionEmojiSchema, ExportQuerySchema, ThreadListQuerySchema, ThreadHistoryQuerySchema, ThreadTaskReportQuerySchema, type ExportFormat,
} from "@ownbot/contracts";
import { RequestError } from "../http/errors.ts";
import { ThreadError, type BotThreadService, type ThreadService } from "../services/threads.ts";
import { parseBody, parseBotId } from "./bots.ts";

function threadId(raw: string): string {
  const parsed = ThreadIdSchema.safeParse(raw);
  if (!parsed.success) throw new ThreadError("not_found");
  return parsed.data.toLowerCase();
}
function queueMessageId(raw: string): string {
  const parsed = RunIdSchema.safeParse(raw);
  if (!parsed.success) throw new ThreadError("not_found");
  return parsed.data;
}

function surfaceScope(c: Context) {
  return { userId: c.get("actorId"), threadId: threadId(c.req.param("id") ?? ""), surfaceId: threadId(c.req.param("surfaceId") ?? "") };
}

function botId(raw: string | undefined): string {
  const id = parseBotId(raw ?? "");
  if (!id) throw new ThreadError("not_found");
  return id;
}

export function botThreadRoutes(service: BotThreadService): Hono {
  const app = new Hono();
  app.get("/", async (c) => c.json(await service.list(c.get("actorId"), botId(c.req.param("botId")))));
  app.post("/inbox", async (c) => c.json(await service.openInbox(c.get("actorId"), botId(c.req.param("botId")))));
  app.post("/", async (c) => {
    const id = botId(c.req.param("botId"));
    const userId = c.get("actorId");
    await service.requireBot(userId, id, true);
    const body = await parseBody(c, CreateThreadBodySchema);
    return c.json(await service.create(userId, id, body), 201);
  });
  return app;
}

const EXPORT_CONTENT_TYPES: Record<ExportFormat, string> = {
  json: "application/json; charset=utf-8",
  md: "text/markdown; charset=utf-8",
};

export function threadRoutes(service: ThreadService): Hono {
  const app = new Hono();
  app.get("/", async (c) => {
    const query = ThreadListQuerySchema.safeParse(c.req.query());
    if (!query.success) throw new RequestError("invalid_query");
    return c.json(await service.list(c.get("actorId"), query.data));
  });
  app.get("/:id", async (c) => c.json(await service.get(c.get("actorId"), threadId(c.req.param("id")))));
  app.post("/:id/read-state", async (c) => {
    const id = threadId(c.req.param("id"));
    const userId = c.get("actorId");
    const body = await parseBody(c, ThreadReadStateBodySchema).catch(async (error: unknown) => {
      await service.get(userId, id);
      throw error;
    });
    const result = await service.readState(userId, id, body);
    if (result === "past_end") throw new RequestError("invalid_body");
    return c.json(ThreadReadPositionSchema.parse(result));
  });
  app.get("/:id/messages", async (c) => {
    const id = threadId(c.req.param("id"));
    const query = ThreadHistoryQuerySchema.safeParse(c.req.query());
    if (!query.success) {
      await service.get(c.get("actorId"), id);
      throw new RequestError("invalid_query");
    }
    return c.json(await service.history(c.get("actorId"), id, query.data));
  });
  app.get("/:id/task-reports", async (c) => {
    const id = threadId(c.req.param("id"));
    const userId = c.get("actorId");
    const query = ThreadTaskReportQuerySchema.safeParse(c.req.query());
    if (!query.success) {
      await service.get(userId, id);
      throw new RequestError("invalid_query");
    }
    return c.json(await service.taskReports(userId, id, query.data.scope, query.data.cursor));
  });
  app.get("/:id/surfaces/:surfaceId", async (c) => {
    const surface = await service.surface(c.get("actorId"), threadId(c.req.param("id")), threadId(c.req.param("surfaceId")));
    return c.json(surface, 200, {
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
    });
  });
  app.post("/:id/surfaces/:surfaceId/actions", async (c, next) => {
    await service.requireActionSurface(surfaceScope(c));
    await next();
  }, bodyLimit({ maxSize: A2UI_ACTION_MAX_BYTES, onError: () => { throw new RequestError("invalid_body"); } }), async (c) => {
    const body: unknown = await c.req.json().catch(() => { throw new RequestError("invalid_json"); });
    const request = A2uiActionRequestSchema.safeParse(body);
    if (!request.success) throw new RequestError("invalid_body");
    return c.json(A2uiActionResponseSchema.parse(await service.submitSurfaceAction(surfaceScope(c), request.data)), 202);
  });
  app.post("/:id/clear-context", async (c) => c.json(ClearThreadContextResponseSchema.parse(
    await service.clearContext(c.get("actorId"), threadId(c.req.param("id"))),
  )));
  app.post("/:id/compact", async (c) => c.json(CompactThreadResponseSchema.parse(
    await service.compactContext(c.get("actorId"), threadId(c.req.param("id"))),
  ), 202));

  app.post("/:id/queue", async (c) => {
    const id = threadId(c.req.param("id"));
    const userId = c.get("actorId");
    await service.get(userId, id);
    const body = await parseBody(c, EnqueueChatMessageSchema).catch((error: unknown) => {
      if (error instanceof RequestError && Array.isArray(error.details.issues) &&
        error.details.issues.some(({ path }) => path === "messageId" || /^artifactIds\.\d+$/.test(path))) throw new RequestError("not_found");
      throw error;
    });
    return c.json(await service.enqueue(userId, id, body.messageId, body.text, body.voice, body.artifactIds), 202);
  });
  app.patch("/:id/queue/:messageId", async (c) => {
    const id = threadId(c.req.param("id"));
    const userId = c.get("actorId");
    await service.get(userId, id);
    const message = queueMessageId(c.req.param("messageId"));
    const body = await parseBody(c, EditChatMessageSchema);
    return c.json(await service.changeQueue(userId, id, message, { kind: "edit", text: body.text }));
  });
  for (const kind of ["cancel", "steer", "move-first"] as const) {
    app.post(`/:id/queue/:messageId/${kind}`, async (c) => c.json(await service.changeQueue(
      c.get("actorId"), threadId(c.req.param("id")), queueMessageId(c.req.param("messageId")), { kind },
    )));
  }

  async function react(c: Context, emoji: string, remove: boolean): Promise<Response> {
    const id = threadId(c.req.param("id") ?? "");
    const message = MessageIdSchema.safeParse(c.req.param("messageId") ?? "");
    if (!message.success) throw new ThreadError("not_found");
    return c.json(await service.react(c.get("actorId"), id, message.data, emoji, remove));
  }
  app.post("/:id/messages/:messageId/reactions", async (c) => {
    const body = await parseBody(c, AddReactionBodySchema);
    return react(c, body.emoji, false);
  });
  app.delete("/:id/messages/:messageId/reactions/:emoji", async (c) => {
    const emoji = ReactionEmojiSchema.safeParse(c.req.param("emoji"));
    if (!emoji.success) throw new RequestError("unknown_emoji");
    return react(c, emoji.data, true);
  });
  app.get("/:id/export", async (c) => {
    const query = ExportQuerySchema.safeParse(c.req.queries("format") ?? []);
    if (!query.success) throw new RequestError("invalid_format");
    const format = query.data;
    const file = await service.export(c.get("actorId"), threadId(c.req.param("id")), format);
    return c.body(file.body, 200, {
      "content-type": EXPORT_CONTENT_TYPES[format],
      "content-disposition": `attachment; filename="${file.filename}"`,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
  });
  app.patch("/:id", async (c) => {
    const id = threadId(c.req.param("id"));
    const userId = c.get("actorId");
    await service.mutable(userId, id);
    const body = await parseBody(c, RenameThreadBodySchema);
    return c.json(await service.rename(userId, id, body.title));
  });
  app.delete("/:id", async (c) => {
    await service.archive(c.get("actorId"), threadId(c.req.param("id")));
    return c.body(null, 204);
  });
  return app;
}

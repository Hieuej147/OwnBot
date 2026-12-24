import { BotIdSchema } from "@ownbot/contracts";
import { getAccessibleBot, getThreadForUser, type Db } from "@ownbot/db";
import type { MiddlewareHandler } from "hono";
import { matchedRoutes } from "hono/route";
import { RequestError } from "../http/errors.ts";

export const MEMBER_ROUTES: ReadonlySet<string> = new Set([
  "DELETE /api/approvals/rules/:ruleId",
  "DELETE /api/artifacts/uploads/:botId/:uploadId",
  "DELETE /api/bots/:id",
  "DELETE /api/me/devices/:id",
  "DELETE /api/me/computers/:id",
  "DELETE /api/me/devices/current",
  "DELETE /api/me/devices/current/push-token",
  "DELETE /api/mcp-servers/:serverId/credential",
  "DELETE /api/vault/keys/:id",
  "DELETE /api/routines/:id",
  "DELETE /api/schedules/:id",
  "DELETE /api/threads/:id",
  "DELETE /api/threads/:id/messages/:messageId/reactions/:emoji",
  "GET /api/approvals",
  "GET /api/approvals/inbox",
  "GET /api/artifacts",
  "GET /api/artifacts/:id",
  "GET /api/artifacts/:id/content",
  "GET /api/artifacts/uploads/config",
  "GET /api/audit",
  "GET /api/audit/export",
  "GET /api/bots",
  "GET /api/bots/:botId/mcp-servers",
  "GET /api/bots/:botId/threads",
  "GET /api/bots/:id",
  "GET /api/config",
  "GET /api/events",
  "GET /api/mcp-servers",
  "GET /api/mcp-servers/:serverId",
  "GET /api/mcp-servers/:serverId/credential",
  "GET /api/mcp-servers/credentials",
  "GET /api/me",
  "GET /api/me/devices",
  "GET /api/me/computers",
  "GET /api/bots/:id/user-computer-grant",
  "GET /api/me/devices/current/push-token",
  "GET /api/me/devices/current/push-token/:id/settings",
  "GET /api/me/timezone",
  "GET /api/notifications",
  "GET /api/routines",
  "GET /api/routines/:id/fires",
  "GET /api/routines/:id/runs",
  "GET /api/schedules",
  "GET /api/schedules/:id/fires",
  "GET /api/schedules/:id/runs",
  "GET /api/providers",
  "GET /api/search",
  "GET /api/tasks",
  "GET /api/tasks/:id",
  "GET /api/threads",
  "GET /api/threads/:id",
  "GET /api/threads/:id/events",
  "GET /api/threads/:id/export",
  "GET /api/threads/:id/messages",
  "GET /api/threads/:id/surfaces/:surfaceId",
  "GET /api/usage",
  "GET /api/vault",
  "GET /api/vault/requests",
  "GET /api/voice/status",
  "PATCH /api/approvals/preferences",
  "PATCH /api/approvals/rules/:ruleId",
  "PATCH /api/bots/:id",
  "PATCH /api/me/devices/current/push-token/:id/settings",
  "PATCH /api/me/devices/current/push-token/:id/delivery",
  "PATCH /api/notifications/:id",
  "PATCH /api/routines/:id",
  "PATCH /api/schedules/:id",
  "PATCH /api/threads/:id",
  "PATCH /api/threads/:id/queue/:messageId",
  "PATCH /api/vault/keys/:id",
  "POST /api/agents/:botId/runs",
  "POST /api/approvals/inbox/:interruptId/answer",
  "POST /api/approvals/rules",
  "POST /api/bots",
  "POST /api/bots/:botId/threads",
  "POST /api/bots/:botId/threads/inbox",
  "POST /api/me/devices",
  "POST /api/me/devices/sign-in/decision",
  "POST /api/me/devices/sign-in/request",
  "POST /api/me/devices/web-session",
  "POST /api/me/leave",
  "POST /api/me/timezone/adopt",
  "POST /api/notifications/:id/complete",
  "POST /api/routines",
  "POST /api/routines/:id/disable",
  "POST /api/routines/:id/enable",
  "POST /api/routines/:id/run",
  "POST /api/schedules",
  "POST /api/schedules/:id/disable",
  "POST /api/schedules/:id/enable",
  "POST /api/schedules/:id/run",
  "POST /api/tasks",
  "POST /api/tasks/:id/actions",
  "POST /api/threads/:id/clear-context",
  "POST /api/threads/:id/compact",
  "POST /api/threads/:id/messages/:messageId/reactions",
  "POST /api/threads/:id/queue",
  "POST /api/threads/:id/queue/:messageId/cancel",
  "POST /api/threads/:id/queue/:messageId/move-first",
  "POST /api/threads/:id/queue/:messageId/steer",
  "POST /api/threads/:id/read-state",
  "POST /api/threads/:id/skill-questions/:questionId",
  "POST /api/threads/:id/surfaces/:surfaceId/actions",
  "POST /api/threads/:threadId/runs/:runId/stop",
  "POST /api/voice/:botId/speak",
  "POST /api/voice/:botId/transcribe",
  "POST /api/vault/requests/:interruptId/answer",
  "PUT /api/artifacts/uploads/:botId/:uploadId",
  "PUT /api/me/timezone",
  "PUT /api/bots/:id/user-computer-grant",
  "PUT /api/bots/:id/user-computer-grant/commands",
  "PUT /api/me/devices/current/push-token",
  "PUT /api/mcp-servers/:serverId/credential",
]);
const BOT_PATH = /^\/api\/bots\/([^/]+)(?:\/|$)/;
const THREAD_PATH = /^\/api\/threads\/([^/]+)(?:\/|$)/;

/** Members can use granted resources and their chats. Host configuration is available to managers. */
export function guardHostResources(db: Db): MiddlewareHandler {
  return async (c, next) => {
    if (!c.get("hostMember")) return next();
    const routes = matchedRoutes(c).slice(c.req.routeIndex + 1);
    if (routes.length === 0 || routes.some(({ method, path }) => !MEMBER_ROUTES.has(`${method} ${path}`))) {
      throw new RequestError("not_found");
    }
    const path = c.req.path;
    const userId = c.get("actorId");
    const bot = BOT_PATH.exec(path);
    if (bot) {
      const id = BotIdSchema.safeParse(bot[1]);
      if (!id.success || !await getAccessibleBot(db, { userId, botId: id.data.toLowerCase() })) {
        throw new RequestError("not_found");
      }
    }
    const thread = THREAD_PATH.exec(path);
    if (thread) {
      const id = BotIdSchema.safeParse(thread[1]);
      const row = id.success ? await getThreadForUser(db, { userId, threadId: id.data.toLowerCase() }) : undefined;
      if (!row || !await getAccessibleBot(db, { userId, botId: row.botId })) throw new RequestError("not_found");
    }
    await next();
  };
}

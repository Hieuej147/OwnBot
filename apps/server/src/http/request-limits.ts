import type { Context } from "hono";
import { matchedRoutes } from "hono/route";
import { RequestError } from "./errors.ts";

function requestBudget(max: number, windowMs: number) {
  const users = new Map<string, { count: number; expiresAt: number }>();
  const addresses = new Map<string, { count: number; expiresAt: number }>();
  const maxKeys = 10_000;
  return (c: Context, userId?: string) => {
    const now = Date.now();
    const entries = userId ? users : addresses;
    const key = userId ?? c.get("clientIp") ?? "unknown";
    // Fixed windows expire in insertion order.
    for (const [entry, bucket] of entries) {
      if (now < bucket.expiresAt) break;
      entries.delete(entry);
    }
    const bucket = entries.get(key);
    if (bucket) {
      if (bucket.count >= max) throw new RequestError("rate_limit");
      bucket.count++;
      return;
    }
    // Anonymous address churn must not evict a live bucket or grow memory without bound.
    if (entries.size >= maxKeys) throw new RequestError("rate_limit");
    entries.set(key, { count: 1, expiresAt: now + windowMs });
  };
}

export type CheckRequestBudget = (c: Context, userId?: string) => void;

export function createRequestLimits({ sendRequestsPerMinute = 30 }: { sendRequestsPerMinute?: number } = {}): CheckRequestBudget {
  // Allow bursts across tabs and channels, while bounding writes and run admission per actor.
  const send = requestBudget(sendRequestsPerMinute, 60_000);
  // Invitation code attempts should be infrequent. An upload often uses two requests: preview and save.
  const invite = requestBudget(10, 15 * 60_000);
  const mobileSignIn = requestBudget(30, 60_000);
  const skill = requestBudget(12, 60_000);
  const transcription = requestBudget(30, 60_000);
  const speech = requestBudget(120, 60_000);
  const policies = new Map([
    ["POST /api/agents/:botId/runs", send],
    ["POST /api/threads/:id/queue", send],
    ["POST /api/threads/:id/queue/:messageId/steer", send],
    ["POST /api/channels/:id/messages", send],
    ["POST /api/channels/:id/send", send],
    ["POST /api/channels/:id/tasks", send],
    ["POST /api/channels/:id/tasks/:taskId/resume", send],
    ["POST /api/invitations/accept", invite],
    ["POST /api/device-sign-in/begin", mobileSignIn],
    ["POST /api/device-sign-in/exchange", mobileSignIn],
    ["POST /api/device-sign-in/cancel", mobileSignIn],
    ["POST /api/me/devices/sign-in/request", mobileSignIn],
    ["POST /api/me/devices/sign-in/decision", mobileSignIn],
    ["POST /api/me/devices/web-session", mobileSignIn],
    ["GET /api/desktop-session", mobileSignIn],
    ["POST /api/skills/import/preview", skill],
    ["POST /api/skills/import/save", skill],
    ["POST /api/skills/import/github", skill],
    ["POST /api/voice/:botId/transcribe", transcription],
    ["POST /api/voice/:botId/speak", speech],
    ["POST /api/admin/voice/test", transcription],
  ]);
  return (c, userId) => {
    const route = matchedRoutes(c).find(({ method }) => method === c.req.method);
    if (route) policies.get(`${route.method} ${route.path}`)?.(c, userId);
  };
}

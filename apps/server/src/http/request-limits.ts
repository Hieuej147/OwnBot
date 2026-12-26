import type { Context } from "hono";
import { matchedRoutes } from "hono/route";
import type { LimitStore } from "../services/limit-store.ts";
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

type Policy = keyof ReturnType<typeof budgets>;

function budgets(sendRequestsPerMinute: number) {
  // Uploads can use two requests (preview and save). Invitation attempts should be infrequent.
  return {
    send: [sendRequestsPerMinute, 60_000],
    invite: [10, 15 * 60_000],
    mobileSignIn: [30, 60_000],
    skill: [12, 60_000],
    transcription: [30, 60_000],
    speech: [120, 60_000],
  } as const;
}

const policies = new Map<string, Policy>([
  ["POST /api/agents/:botId/runs", "send"],
  ["POST /api/threads/:id/queue", "send"],
  ["POST /api/threads/:id/queue/:messageId/steer", "send"],
  ["POST /api/channels/:id/messages", "send"],
  ["POST /api/channels/:id/send", "send"],
  ["POST /api/channels/:id/tasks", "send"],
  ["POST /api/channels/:id/tasks/:taskId/resume", "send"],
  ["POST /api/invitations/accept", "invite"],
  ["POST /api/device-sign-in/begin", "mobileSignIn"],
  ["POST /api/device-sign-in/exchange", "mobileSignIn"],
  ["POST /api/device-sign-in/cancel", "mobileSignIn"],
  ["POST /api/me/devices/sign-in/request", "mobileSignIn"],
  ["POST /api/me/devices/sign-in/decision", "mobileSignIn"],
  ["POST /api/me/devices/web-session", "mobileSignIn"],
  ["GET /api/desktop-session", "mobileSignIn"],
  ["POST /api/skills/import/preview", "skill"],
  ["POST /api/skills/import/save", "skill"],
  ["POST /api/skills/import/github", "skill"],
  ["POST /api/voice/:botId/transcribe", "transcription"],
  ["POST /api/voice/:botId/speak", "speech"],
  ["POST /api/admin/voice/test", "transcription"],
]);

function requestPolicy(c: Context) {
  const route = matchedRoutes(c).find(({ method }) => method === c.req.method);
  return route && policies.get(`${route.method} ${route.path}`);
}

// Public sign-in and rejected authentication requests keep their existing local budgets.
export function createRequestLimits({ sendRequestsPerMinute = 30 }: { sendRequestsPerMinute?: number } = {}): CheckRequestBudget {
  const local = new Map(Object.entries(budgets(sendRequestsPerMinute)).map(([key, [max, window]]) => [key, requestBudget(max, window)]));
  return (c, userId) => {
    const policy = requestPolicy(c);
    if (policy) local.get(policy)!(c, userId);
  };
}

export function createMemberRequestLimits(store: LimitStore, sendRequestsPerMinute = 30) {
  const limits = budgets(sendRequestsPerMinute);
  return async (c: Context, userId: string) => {
    const policy = requestPolicy(c);
    if (!policy) return;
    const [max, window] = limits[policy];
    if (!await store.consume(userId, policy, max, window)) throw new RequestError("rate_limit");
  };
}

import { createHash } from "node:crypto";
import type { BaseEvent } from "@ag-ui/core";
import { CHANGE_CHANNEL, type DatabaseHandle, type Db } from "@ownbot/db";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { testLimitStore } from "../services/limit-store.test-helper.ts";
import { createApp } from "../app.ts";
import type { AppAuth } from "../auth/app-auth.ts";
import { createAuth } from "../auth/better-auth.ts";
import { runWithLogContext } from "../logging/context.ts";
import { captureLogs } from "@ownbot/runner/logging/memory-sink.ts";

const mocks = vi.hoisted(() => ({
  getBrowserSessionAccess: vi.fn(), getAllMembersWebAccess: vi.fn(), recordBotHookFailure: vi.fn(), getAccessibleBot: vi.fn(),
  requireMembership: vi.fn(), adoptAccountTimezone: vi.fn(), tail: vi.fn(),
}));
vi.mock("@ownbot/db", async (importOriginal) => ({
  ...await importOriginal<typeof import("@ownbot/db")>(),
  ...mocks,
  isLocalOwnerEnabled: async () => true,
  getActorAccessEpoch: async () => 0,
  getSignInIdentity: async () => ({ email: "member@example.test", emailVerified: true, providers: [] }),
}));
vi.mock("@ownbot/runner/services/event-tail.ts", () => ({ createEventTail: mocks.tail }));

const origin = "https://ownbot.example.test";
const id = "00000000-0000-4000-8000-000000000001";
const authHandler = vi.fn(async (request: Request) => new Response(await request.text(), {
  headers: { "x-seen-ip": request.headers.get("x-ownbot-client-ip") ?? "missing" },
}));

function setup(listen?: DatabaseHandle["listen"], sendRequestsPerMinute?: number) {
  const auth = {
    mode: "providers", trustedOrigins: [origin], settings: { baseUrl: origin, initialAdminEmails: [] },
    auth: { handler: authHandler, api: { getSession: async ({ headers }: { headers: Headers }) => {
      const userId = headers.get("cookie");
      return userId ? { user: { id: userId, email: "member@example.test" }, session: { id: `session-${userId}` } } : null;
    } } },
  } as unknown as AppAuth;
  return createApp({ db: {} as Db, auth, listen, limitStore: testLimitStore(), ...(sendRequestsPerMinute ? { sendRequestsPerMinute } : {}) });
}

function socket(remoteAddress: string) {
  return { incoming: { socket: { remoteAddress } } };
}

function post(cookie?: string, headers: Record<string, string> = {}, body = "{") {
  return { method: "POST", headers: { origin, "content-type": "application/json", ...(cookie ? { cookie } : {}), ...headers }, body };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("TRUSTED_PROXIES", undefined);
  vi.stubEnv("CLIENT_IP_HEADER", undefined);
  mocks.getBrowserSessionAccess.mockResolvedValue({ role: "admin", hostOwnerId: id });
  mocks.getAccessibleBot.mockResolvedValue({ id, archivedAt: null });
  mocks.tail.mockImplementation(() => (async function* (): AsyncIterableIterator<BaseEvent> {})());
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

test("Better Auth uses the database, OAuth path rules, and only the server's IP header", () => {
  vi.stubEnv("AUTH_RATE_LIMIT_ENABLED", "true");
  const auth = createAuth({
    mode: "providers", baseUrl: origin, secret: "a-test-secret-for-better-auth-only", trustedOrigins: [origin],
    initialAdminEmails: [], allowedEmailDomains: [], google: { clientId: "test", clientSecret: "test" },
  }, {} as Db);
  expect(auth.options.rateLimit).toMatchObject({
    enabled: true, storage: "database", customRules: {
      "/sign-in/social": { max: 10, window: 900 }, "/callback/google": { max: 30, window: 60 }, "**": false,
    },
  });
  expect(auth.options.advanced?.ipAddress?.ipAddressHeaders).toEqual(["x-ownbot-client-ip"]);
});

test("Better Auth diagnostics use the shared redacting logger", async () => {
  const capture = captureLogs();
  try {
    const auth = createAuth({
      mode: "providers", baseUrl: origin, secret: "a-test-secret-for-better-auth-only", trustedOrigins: [origin],
      initialAdminEmails: [], allowedEmailDomains: [], google: { clientId: "test", clientSecret: "test" },
    }, {} as Db);
    const context = await auth.$context;
    runWithLogContext({ correlationId: "auth-request" }, () => {
      context.logger.error("OAuth failed at https://provider.example.test/?code=private-code", { token: "private-token" });
    });
    expect(capture.records).toContainEqual(expect.objectContaining({
      level: "error", entry: { event: "auth.library_error", message: "OAuth failed at [Redacted]" },
      context: { correlationId: "auth-request" },
    }));
    expect(JSON.stringify(capture.records)).not.toMatch(/private-code|private-token/);
  } finally {
    capture.restore();
  }
});

test("people administration uses the request actor and resolves it again on the next request", async () => {
  const app = setup();
  const path = "/api/admin/host/member-web-access";
  mocks.getAllMembersWebAccess.mockResolvedValue(true);
  mocks.getBrowserSessionAccess.mockResolvedValueOnce({ role: "owner", hostOwnerId: "alice" });

  const first = await app.request(path, { headers: { cookie: "alice" } });
  expect(first.status).toBe(200);
  await expect(first.json()).resolves.toEqual({ allowed: true });
  expect(mocks.getBrowserSessionAccess).toHaveBeenCalledTimes(1);

  const second = await app.request(path, { headers: { cookie: "alice" } });
  expect(second.status).toBe(403);
  expect(mocks.getBrowserSessionAccess).toHaveBeenCalledTimes(2);
  expect(mocks.getAllMembersWebAccess).toHaveBeenCalledTimes(1);
});

test("cookie-session POST rejects a cross-site Origin before the handler", async () => {
  const app = setup();
  const path = "/api/me/timezone/adopt";
  const timezone = "Asia/Ho_Chi_Minh";
  const body = JSON.stringify({ timezone });
  mocks.adoptAccountTimezone.mockResolvedValue(timezone);
  const response = await app.request(path, post("alice", { origin: "https://other.example.test", referer: `${origin}/` }, body));
  expect(mocks.getBrowserSessionAccess).toHaveBeenCalledExactlyOnceWith(expect.anything(), "alice", "session-alice");
  expect(response.status).toBe(403);
  await expect(response.json()).resolves.toEqual({ error: "origin_refused" });
  expect(mocks.adoptAccountTimezone).not.toHaveBeenCalled();
  const accepted = await app.request(path, post("alice", {}, body));
  expect(accepted.status).toBe(200);
  await expect(accepted.json()).resolves.toEqual({ timezone });
  expect(mocks.adoptAccountTimezone).toHaveBeenCalledExactlyOnceWith(expect.anything(), "alice", timezone);
});

test("Better Auth receives only the address resolved from the socket and trusted hops", async () => {
  vi.stubEnv("TRUSTED_PROXIES", "127.0.0.1, 192.0.2.0/24");
  const app = setup();
  const send = (peer: string, forwarded: string) => app.request("/api/auth/sign-in/social", post(undefined, {
    "x-ownbot-client-ip": "198.51.100.99", "x-forwarded-for": forwarded,
  }, '{"provider":"google"}'), socket(peer));
  const viaCaddy = await send("::ffff:127.0.0.1", "198.51.100.99, [2001:0DB8::1]:443, 192.0.2.7");
  expect(viaCaddy.headers.get("x-seen-ip")).toBe("2001:db8::1");
  expect(await viaCaddy.text()).toBe('{"provider":"google"}');
  expect((await send("198.51.100.10", "198.51.100.99")).headers.get("x-seen-ip")).toBe("198.51.100.10");
  expect((await send("127.0.0.1", "198.51.100.99, broken")).headers.get("x-seen-ip")).toBe("127.0.0.1");
  expect((await app.request("/api/auth/get-session", { headers: { "x-ownbot-client-ip": "198.51.100.99" } })).headers.get("x-seen-ip")).toBe("missing");
});

test("signed ingress charges failed signatures to the resolved client", async () => {
  const app = setup();
  const failure = (peer: string, ip: string) => app.request(`/api/bots/${id}/webhook`, post(undefined, {
    "content-length": "1", "x-forwarded-for": ip,
  }), socket(peer));
  expect((await failure("127.0.0.1", "203.0.113.1")).status).toBe(401);
  expect((await failure("127.0.0.1", "203.0.113.2")).status).toBe(401);
  expect((await failure("198.51.100.1", "203.0.113.9")).status).toBe(401);
  expect(mocks.recordBotHookFailure.mock.calls.map(([, input]) => input.clientKey)).toEqual(
    ["203.0.113.1", "203.0.113.2", "198.51.100.1"].map((ip) => createHash("sha256").update(ip).digest("hex").slice(0, 32)),
  );
});

test("proxy trust can be disabled explicitly", async () => {
  vi.stubEnv("TRUSTED_PROXIES", "none");
  const app = setup();
  const response = await app.request("/api/auth/get-session", {
    headers: { "x-forwarded-for": "198.51.100.99" },
  }, socket("127.0.0.1"));
  expect(response.headers.get("x-seen-ip")).toBe("127.0.0.1");
});

test.each([
  { path: `/api/agents/${id}/runs`, alternate: `/api/channels/${id}/send`, max: 30, windowMs: 60_000 },
  { path: "/api/invitations/accept", alternate: "/api/invitations/accept", max: 10, windowMs: 900_000 },
  { path: "/api/skills/import/preview", alternate: "/api/skills/import/save", max: 12, windowMs: 60_000 },
])("$path shares a budget by signed-in user and resets after its window", async ({ path, alternate, max, windowMs }) => {
  vi.useFakeTimers();
  const app = setup();
  for (let i = 0; i < max; i++) expect((await app.request(path, post("alice"))).status).toBe(400);
  const limited = await app.request(alternate, post("alice"), socket("198.51.100.15"));
  expect(limited.status).toBe(429);
  await expect(limited.json()).resolves.toEqual({ error: "rate_limit" });
  expect((await app.request(path, post("bob"))).status).toBe(400);
  vi.setSystemTime(Date.now() + windowMs);
  expect((await app.request(path, post("alice"))).status).toBe(400);
});

test.each([
  ["/api/invitations/accept", 10], [`/api/agents/${id}/runs`, 30], ["/api/skills/import/preview", 12],
] as const)("%s limits anonymous attempts by resolved IP", async (path, max) => {
  const app = setup();
  const send = (peer: string, ip: string) => app.request(path, post(undefined, { "x-forwarded-for": ip }), socket(peer));
  for (let i = 0; i < max; i++) expect((await send("198.51.100.10", `203.0.113.${i}`)).status).toBe(401);
  expect((await send("198.51.100.10", "203.0.113.99")).status).toBe(429);
  for (let i = 0; i < max; i++) expect((await send("127.0.0.1", "203.0.113.1")).status).toBe(401);
  expect((await send("127.0.0.1", "203.0.113.1")).status).toBe(429);
  expect((await send("127.0.0.1", "203.0.113.2")).status).toBe(401);
});

test("mobile sign-in shares an IP limit across its public endpoints", async () => {
  const app = setup();
  const peer = socket("198.51.100.10");
  for (let i = 0; i < 30; i++) {
    const refused = await app.request("/api/device-sign-in/begin", post(), peer);
    expect(refused.status).toBe(404);
  }
  expect((await app.request("/api/device-sign-in/exchange", post(), peer)).status).toBe(429);
  const handoff = await app.request("/api/desktop-session?code=invalid", {}, peer);
  expect(handoff.status).toBe(429);
  expect(handoff.headers.get("cache-control")).toBe("no-store");
  expect(handoff.headers.get("referrer-policy")).toBe("no-referrer");
  const freshAddress = await app.request("/api/desktop-session", {}, socket("198.51.100.12"));
  expect(freshAddress.status).toBe(303);
  expect(freshAddress.headers.get("location")).toBe("/api/desktop-session/expired");
  expect((await app.request("/api/device-sign-in/cancel", post(), socket("198.51.100.11"))).status).toBe(404);
});

test("the desktop session code route hides itself from single-user credentials", async () => {
  const app = createApp({ db: {} as Db, limitStore: testLimitStore(), auth: { mode: "single_user", trustedOrigins: [origin] } });
  const response = await app.request("/api/me/devices/web-session", { method: "POST", headers: { origin } });
  expect(response.status).toBe(404);
  expect(await response.json()).toEqual({ error: "not_found" });
});

test.each([
  ["/api/bots", 2 * 1024 * 1024], ["/api/auth/sign-in/social", 64 * 1024], ["/api/invitations/accept", 4 * 1024],
  [`/api/agents/${id}/runs`, 16 * 1024 * 1024], ["/api/skills/import/preview", 11 * 1024 * 1024],
] as const)("%s refuses oversized bytes before parsing and allows the declared boundary", async (path, bytes) => {
  const app = setup();
  const rejected = await app.request(path, post("alice", { "content-length": String(bytes + 1) }));
  expect(rejected.status).toBe(413);
  await expect(rejected.json()).resolves.toEqual({ error: "body_too_large" });
  expect(authHandler).not.toHaveBeenCalled();
  const atLimit = await app.request(path, post("alice", { "content-length": String(bytes) }));
  expect(atLimit.status).toBe(path.includes("/auth/") ? 200 : 400);
});

test("counts chunked bytes before the parser and cancels an oversized stream", async () => {
  const app = setup();
  const cancel = vi.fn();
  const request = new Request(`${origin}/api/auth/sign-in/social`, {
    method: "POST", headers: { origin, "content-length": "2", "transfer-encoding": "chunked" },
    body: new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(64 * 1024 + 1)); }, cancel }),
    duplex: "half",
  } as RequestInit & { duplex: "half" });
  expect((await app.request(request)).status).toBe(413);
  expect(authHandler).not.toHaveBeenCalled();
  expect(cancel).toHaveBeenCalledOnce();

  const payload = JSON.stringify("é".repeat((64 * 1024 - 2) / 2));
  const bytes = new TextEncoder().encode(payload);
  const boundary = await app.request(new Request(`${origin}/api/auth/sign-in/social`, {
    method: "POST", headers: { origin },
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.subarray(0, 4096));
        controller.enqueue(bytes.subarray(4096));
        controller.close();
      },
    }),
    duplex: "half",
  } as RequestInit & { duplex: "half" }));
  expect(boundary.status).toBe(200);
  await expect(boundary.text()).resolves.toBe(payload);
});

test.each([["/api/events", 4], [`/api/threads/${id}/events`, 8]] as const)("%s limits streams by user and releases a cancelled slot", async (path, max) => {
  const app = setup();
  const send = (cookie: string, target: string = path) => app.request(target, { headers: { cookie } });
  const open = await Promise.all(Array.from({ length: max }, () => send("alice")));
  try {
    expect(open.map((response) => response.status)).toEqual(Array(max).fill(200));
    const refused = await send("alice");
    expect(refused.status).toBe(429);
    await expect(refused.json()).resolves.toEqual({ error: "rate_limit" });
    if (path !== "/api/events") {
      expect((await send("alice", "/api/threads/invalid/events")).status).toBe(404);
      const body = JSON.stringify({
        threadId: id, runId: crypto.randomUUID(), messages: [{ id: "m1", role: "user", content: "Hello" }],
        state: {}, tools: [], context: [], forwardedProps: {},
      });
      expect((await app.request(`/api/agents/${id}/runs`, post("alice", {}, body))).status).toBe(429);
    }
    const other = await send("bob");
    expect(other.status).toBe(200);
    await other.body!.cancel();
    await open[0]!.body!.cancel();
    const replacement = await send("alice");
    expect(replacement.status).toBe(200);
    await replacement.body!.cancel();
  } finally {
    await Promise.all(open.map((response) => response.body?.cancel()));
  }
});

test("HEAD requests retain SSE headers without opening a change listener or run tail", async () => {
  const listen = vi.fn<DatabaseHandle["listen"]>(async () => ({ async unlisten() {} }));
  const app = setup(listen);
  for (const path of ["/api/events", `/api/threads/${id}/events`]) {
    const response = await app.request(path, { method: "HEAD", headers: { cookie: "alice" } });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    expect(response.body).toBeNull();
  }
  expect(listen).not.toHaveBeenCalled();
  expect(mocks.tail).not.toHaveBeenCalled();
});

test("run slots are released on setup failure, iterator failure, and natural completion", async () => {
  const app = setup();
  const send = () => app.request(`/api/threads/${id}/events`, { headers: { cookie: "alice" } });
  mocks.tail.mockRejectedValueOnce(new Error("Tail setup failed"));
  expect((await send()).status).toBe(500);
  mocks.tail.mockImplementationOnce(() => (async function* (): AsyncIterableIterator<BaseEvent> {
    yield { type: "RUN_STARTED", threadId: id, runId: id } as BaseEvent;
    throw new Error("Tail read failed");
  })());
  const failed = await send();
  expect(await failed.text()).toContain("RUN_STARTED");
  const completed = await send();
  expect(await completed.text()).toBe("");
  const replies = await Promise.all(Array.from({ length: 8 }, send));
  expect(replies.map(({ status }) => status)).toEqual(Array(8).fill(200));
  await Promise.all(replies.map((response) => response.body?.cancel()));
});

test("aborting more than eight run streams for one user releases every slot without a body cancel", async () => {
  const app = setup();
  const started = { type: "RUN_STARTED", threadId: id, runId: id } as BaseEvent;
  const detach = vi.fn(async () => ({ done: true as const, value: undefined }));
  mocks.tail.mockImplementation(() => ({
    [Symbol.asyncIterator]: () => ({ next: async () => ({ done: false, value: started }), return: detach }),
  }));

  for (let i = 0; i < 10; i++) {
    const abort = new AbortController();
    const response = await app.request(`/api/threads/${id}/events`, {
      headers: { cookie: "alice" }, signal: abort.signal,
    });
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    expect((await reader.read()).done).toBe(false);
    abort.abort();
    reader.releaseLock();
  }
  expect(detach).toHaveBeenCalledTimes(10);
});

test("an open change feed closes before delivering a change once its credential is invalid", async () => {
  let notify!: (payload: string) => void;
  const app = setup(async (channel, deliver) => {
    if (channel === CHANGE_CHANNEL) notify = deliver;
    return { async unlisten() {} };
  });
  const response = await app.request("/api/events", { headers: { cookie: id } });
  const reader = response.body!.getReader();
  try {
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("event: ready");
    mocks.getBrowserSessionAccess.mockResolvedValue(undefined);
    notify(JSON.stringify({ userIds: [id], change: { topic: "bots" } }));
    expect(await reader.read()).toEqual({ done: true, value: undefined });
  } finally {
    await reader.cancel();
  }
});

test("an idle change feed rechecks the credential within a minute of heartbeats and disconnects", async () => {
  vi.useFakeTimers();
  const app = setup();
  const response = await app.request("/api/events", { headers: { cookie: id } });
  const reader = response.body!.getReader();
  try {
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("event: ready");
    mocks.getBrowserSessionAccess.mockResolvedValue(undefined);
    await vi.advanceTimersByTimeAsync(60_000);
    // Until the check, the stream carries only content-free pings.
    let text = "";
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) text += new TextDecoder().decode(chunk.value);
    expect(text.split("\n\n").filter(Boolean).every((frame) => frame.startsWith("event: ping"))).toBe(true);
  } finally {
    await reader.cancel();
  }
});

test("an isolated test stack may raise the per-user send budget", async () => {
  vi.useFakeTimers();
  const app = setup(undefined, 31);
  for (let i = 0; i < 31; i++) expect((await app.request(`/api/agents/${id}/runs`, post("alice"))).status).toBe(400);
  expect((await app.request(`/api/agents/${id}/runs`, post("alice"))).status).toBe(429);
});

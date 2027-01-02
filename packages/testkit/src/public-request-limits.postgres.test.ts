import { and, eq, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, beforeAll, describe, expect, onTestFinished, test, vi } from "vitest";
import { CHANGE_CHANNEL, createBot, createThread, createHostDeviceKey, memberRequestLimits, memberStreamLeases, rateLimits, reserveMemberStream, revokeHostSession, revokedAccess, sessions, users } from "@ownbot/db";
import { createScratchDatabase, migrationsFolder, type ScratchDatabase } from "@ownbot/db/migration-test-db";
import { createApp } from "@ownbot/server";
import { asUser, seedActor } from "./harness.ts";
import { TEST_ORIGIN } from "./test-auth-env.ts";

describe.skipIf(process.env.VERIFY_DATABASE !== "1")("public request limits on Postgres", () => {
  let scratch: ScratchDatabase;

  beforeAll(async () => {
    scratch = await createScratchDatabase();
    await migrate(scratch.handle.db, { migrationsFolder });
  });
  afterAll(async () => { await scratch?.drop(); });

  test("two API instances share a member's send budget", async () => {
    const db = scratch.handle.db;
    const userId = await seedActor(db);
    const bot = await createBot(db, { userId, name: "Rate limit test" });
    const apps = [createApp({ db }), createApp({ db })];
    const send = (i: number) => apps[i % 2]!.request(`/api/agents/${bot.id}/runs`, {
      method: "POST", headers: { ...asUser(userId), origin: TEST_ORIGIN, "content-type": "application/json" }, body: "{",
    });
    const responses = await Promise.all(Array.from({ length: 31 }, (_, i) => send(i)));
    expect(responses.filter(({ status }) => status === 400)).toHaveLength(30);
    const refused = responses.filter(({ status }) => status === 429);
    expect(refused).toHaveLength(1);
    await expect(refused[0]!.json()).resolves.toEqual({ error: "rate_limit" });
    expect((await send(0)).status).toBe(429);
    expect((await send(1)).status).toBe(429);
    await db.update(memberRequestLimits).set({ expiresAt: sql`clock_timestamp() - interval '1 second'` })
      .where(and(eq(memberRequestLimits.userId, userId), eq(memberRequestLimits.policy, "send")));
    expect((await send(1)).status).toBe(400);
    const [fresh] = await db.select({ count: memberRequestLimits.count }).from(memberRequestLimits)
      .where(and(eq(memberRequestLimits.userId, userId), eq(memberRequestLimits.policy, "send")));
    expect(fresh?.count).toBe(1);
  });

  test("two API instances share eight run streams and can reuse a released slot", async () => {
    const db = scratch.handle.db;
    const userId = await seedActor(db);
    const bot = await createBot(db, { userId, name: "Stream limit test" });
    const thread = await createThread(db, { userId, botId: bot.id });
    const apps = [createApp({ db }), createApp({ db })];
    const connect = (i: number) => apps[i % 2]!.request(`/api/threads/${thread.id}/events`, { headers: asUser(userId) });
    const responses = await Promise.all(Array.from({ length: 8 }, (_, i) => connect(i)));
    try {
      expect(responses.map(({ status }) => status)).toEqual(Array(8).fill(200));
      const refused = await connect(1);
      expect(refused.status).toBe(429);
      await expect(refused.json()).resolves.toEqual({ error: "rate_limit" });
      await responses[0]!.body!.cancel();
      const replacement = await connect(1);
      expect(replacement.status).toBe(200);
      await replacement.body!.cancel();
      // Reserve directly so the abandoned slot has no API heartbeat.
      const abandoned = crypto.randomUUID();
      expect(await reserveMemberStream(db, userId, "run", abandoned, 8, 75_000)).toBe(true);
      expect((await connect(0)).status).toBe(429);
      await db.update(memberStreamLeases).set({ expiresAt: sql`clock_timestamp() - interval '1 second'` })
        .where(eq(memberStreamLeases.id, abandoned));
      const recovered = await connect(0);
      expect(recovered.status).toBe(200);
      await recovered.body!.cancel();
    } finally {
      await Promise.all(responses.map((response) => response.body?.cancel()));
    }
  });

  test("auth instances share the database budget for the trusted client and OAuth path", async () => {
    vi.stubEnv("AUTH_RATE_LIMIT_ENABLED", "true");
    vi.stubEnv("TRUSTED_PROXIES", "127.0.0.1");
    vi.stubEnv("CLIENT_IP_HEADER", "x-forwarded-for");
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const db = scratch.handle.db;
    const first = createApp({ db });
    const second = createApp({ db });
    const signIn = (app: typeof first, ip: string, forged = "198.51.100.9") => app.request(`${TEST_ORIGIN}/api/auth/sign-in/social`, {
      method: "POST",
      headers: { origin: TEST_ORIGIN, "content-type": "application/json", "x-forwarded-for": ip, "x-ownbot-client-ip": forged },
      // This provider is absent, so the request exercises rate limiting without contacting an IdP.
      body: JSON.stringify({ provider: "github" }),
    }, { incoming: { socket: { remoteAddress: "127.0.0.1" } } });
    const attempts = await Promise.all(Array.from({ length: 10 }, (_, i) => signIn(i % 2 ? first : second, "203.0.113.1")));
    expect(attempts.map(({ status }) => status)).toEqual(Array(10).fill(404));
    expect((await signIn(second, "203.0.113.1", "198.51.100.10")).status).toBe(429);
    expect((await signIn(first, "203.0.113.2")).status).toBe(404);
    expect((await first.request(`${TEST_ORIGIN}/api/auth/unknown/path`)).status).toBe(404);
    const rows = await db.select().from(rateLimits);
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: "203.0.113.1|/sign-in/social", count: 10 }),
      expect.objectContaining({ key: "203.0.113.2|/sign-in/social", count: 1 }),
    ]));
  });

  async function openFeed(userId: string, headers: Record<string, string>) {
    const db = scratch.handle.db;
    let notify!: (payload: string) => void;
    const app = createApp({ db, listen: async (channel, deliver) => {
      // The feed also listens for revocations; these tests drive only the change channel.
      if (channel === CHANGE_CHANNEL) notify = deliver;
      return { async unlisten() {} };
    } });
    const response = await app.request("/api/events", { headers });
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    onTestFinished(() => reader.cancel());
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("event: ready");
    return {
      reader,
      notify: () => notify(JSON.stringify({ userIds: [userId], change: { topic: "bots" } })),
    };
  }

  test.each(["session expiry", "user revocation"] as const)("the change feed closes after %s", async (reason) => {
    const db = scratch.handle.db;
    const userId = await seedActor(db);
    const feed = await openFeed(userId, asUser(userId));
    if (reason === "session expiry") {
      await db.update(sessions).set({ expiresAt: new Date(0) }).where(eq(sessions.userId, userId));
    } else {
      const [user] = await db.select({ email: users.email }).from(users).where(eq(users.id, userId));
      await db.insert(revokedAccess).values({ email: user!.email, revokedBy: await seedActor(db) });
    }
    feed.notify();
    expect(await feed.reader.read()).toEqual({ done: true, value: undefined });
  });

  test("the change feed closes when its device key is revoked", async () => {
    const db = scratch.handle.db;
    const userId = await seedActor(db);
    const [session] = await db.select({ id: sessions.id }).from(sessions).where(eq(sessions.userId, userId));
    const device = await createHostDeviceKey(db, userId, session!.id, "Test device");
    expect(device).toBeDefined();
    const feed = await openFeed(userId, { authorization: `Bearer ${device!.key}` });
    expect(await revokeHostSession(db, { actorId: userId, userId, id: device!.id, kind: "device" })).toBe(true);
    feed.notify();
    expect(await feed.reader.read()).toEqual({ done: true, value: undefined });
  });
});

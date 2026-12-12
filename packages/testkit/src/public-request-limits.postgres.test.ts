import { eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, beforeAll, describe, expect, onTestFinished, test, vi } from "vitest";
import { createHostDeviceKey, rateLimits, revokeHostSession, revokedAccess, sessions, users } from "@ownbot/db";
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
    const app = createApp({ db, listen: async (_channel, deliver) => {
      notify = deliver;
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

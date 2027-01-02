import { createHash, randomUUID } from "node:crypto";
import { createDb, hostDeviceKeys, sessions, userRoles, users } from "@ownbot/db";
import { createScratchDatabase, migrateScratchDatabase } from "@ownbot/db/migration-test-db";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { expect, test, vi } from "vitest";
import { mapHttpError } from "../../../apps/server/src/http/errors.ts";
import { createPersonalProviders } from "../../../apps/server/src/services/personal-providers.ts";
import { requireUser, type AppAuth } from "../../../apps/server/src/auth/app-auth.ts";

test.skipIf(process.env.VERIFY_DATABASE !== "1")("resolves each request actor and rechecks provider credentials on the transaction connection", async () => {
  const scratch = await createScratchDatabase();
  const { db, close } = createDb(scratch.url, { DB_POOL_MAX: "1" });
  const ownerId = randomUUID();
  const memberId = randomUUID();
  const sessionId = randomUUID();
  const deviceId = randomUUID();
  const key = "obd_" + "x".repeat(43);
  const expiresAt = new Date(Date.now() + 3_600_000);
  try {
    await migrateScratchDatabase(scratch);
    await db.insert(users).values([
      { id: ownerId, email: "owner@example.test" },
      { id: memberId, email: "member@example.test", name: "Fixture member" },
    ]);
    await db.insert(userRoles).values([{ userId: ownerId, role: "owner" }, { userId: memberId, role: "member" }]);
    await db.insert(sessions).values({ id: sessionId, userId: memberId, expiresAt, token: randomUUID() });
    await db.insert(hostDeviceKeys).values({
      id: deviceId, userId: memberId, name: "Fixture device", expiresAt,
      keyHash: createHash("sha256").update(key).digest("hex"),
    });

    const getSession = vi.fn(async () => ({
      user: { id: memberId, email: "member@example.test", name: "Fixture member" }, session: { id: sessionId },
    }));
    const origin = "https://ownbot.example.test";
    const auth = {
      mode: "providers", trustedOrigins: [origin], settings: { baseUrl: origin }, auth: { api: { getSession } },
    } as unknown as AppAuth;

    const app = new Hono();
    app.onError((error, c) => {
      const mapped = mapHttpError(error);
      if (mapped?.kind !== "json") throw error;
      return c.json(mapped.body, mapped.status);
    });
    app.use("*", requireUser(auth, db, () => {}));
    app.get("/actor", (c) => c.json({ actor: c.get("actor"), hostMember: c.get("hostMember"), hostOwnerId: c.get("hostOwnerId") }));

    const personal = createPersonalProviders({
      db, signingKey: "fixture-signing-key", ownerCatalog: async () => undefined,
      executor: {
        available: async () => ["codex"],
        execute: async () => ({ state: "connecting" }),
        models: async () => ({ models: [] }),
        usage: async () => [],
      },
    });
    app.post("/start", async (c) => c.json(await personal.start({
      userId: c.get("actorId"), credentialId: c.get("authCredentialId")!, checkCredential: c.get("checkCredential"),
    }, "codex")));

    const browser = await app.request("/actor");
    expect(browser.status).toBe(200);
    await expect(browser.json()).resolves.toEqual({
      actor: { id: memberId, email: "member@example.test", name: "Fixture member", role: "member" },
      hostMember: true, hostOwnerId: ownerId,
    });
    expect(getSession).toHaveBeenCalledTimes(1);

    await db.update(userRoles).set({ role: "admin" }).where(eq(userRoles.userId, memberId));
    const deviceHeaders = { authorization: "Bearer " + key };
    const device = await app.request("/actor", { headers: deviceHeaders });
    expect(device.status).toBe(200);
    await expect(device.json()).resolves.toMatchObject({ actor: { id: memberId, role: "admin" }, hostMember: false });
    expect(getSession).toHaveBeenCalledTimes(1);

    const started = await app.request("/start", { method: "POST", headers: deviceHeaders });
    expect(started.status).toBe(200);
    await expect(started.json()).resolves.toMatchObject({ state: "connecting" });

    await db.delete(hostDeviceKeys).where(eq(hostDeviceKeys.id, deviceId));
    expect((await app.request("/actor", { headers: deviceHeaders })).status).toBe(401);
    await db.delete(sessions).where(eq(sessions.id, sessionId));
    expect((await app.request("/actor")).status).toBe(401);
    expect(getSession).toHaveBeenCalledTimes(2);
  } finally {
    await close();
    await scratch.drop();
  }
});

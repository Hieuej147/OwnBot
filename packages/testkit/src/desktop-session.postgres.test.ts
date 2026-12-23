import { DesktopSessionCodeSchema, HostDeviceCreatedSchema } from "@ownbot/contracts";
import { desktopSessionCodes, revokeUserAccess, sessions, users, type Db } from "@ownbot/db";
import { createScratchDatabase, migrationsFolder, type ScratchDatabase } from "@ownbot/db/migration-test-db";
import { captureLogs } from "@ownbot/runner/logging/memory-sink.ts";
import { createApp, createAppAuth } from "@ownbot/server";
import { eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { asUser, signInAs } from "./harness.ts";
import { TEST_AUTH_SECRET } from "./test-auth-env.ts";

const origin = "https://ownbot.example.test";
const issuePath = "/api/me/devices/web-session";
const redeemPath = "/api/desktop-session";
const expiredPath = `${redeemPath}/expired`;

describe.skipIf(process.env.VERIFY_DATABASE !== "1")("desktop web session", () => {
  let scratch: ScratchDatabase;
  let db: Db;
  let owner: string;
  let app: ReturnType<typeof createApp>;
  let now: number;

  const providerApp = (allowedEmailDomains = ["example.test"]) => createApp({
    db,
    auth: createAppAuth(db, {
      mode: "providers", baseUrl: origin, secret: TEST_AUTH_SECRET, trustedOrigins: [origin],
      initialAdminEmails: [], allowedEmailDomains, google: { clientId: "test", clientSecret: "test" },
    }),
    desktopSessionNow: () => new Date(now),
  });

  async function person(role: "owner" | "member") {
    const [row] = await db.insert(users).values({
      email: `${crypto.randomUUID()}@example.test`, emailVerified: true, authEpoch: 3,
    }).returning({ id: users.id });
    await signInAs(db, row!.id, role);
    return row!.id;
  }

  function browser(userId: string) {
    return { cookie: `__Secure-${asUser(userId).cookie}`, origin };
  }

  async function device(userId: string) {
    const response = await app.request("/api/me/devices", {
      method: "POST",
      headers: { ...browser(userId), "content-type": "application/json" },
      body: JSON.stringify({ name: "Test desktop" }),
    });
    expect(response.status).toBe(201);
    return HostDeviceCreatedSchema.parse(await response.json());
  }

  function deviceHeaders(key: string) {
    return { authorization: `Bearer ${key}` };
  }

  async function issue(key: string) {
    const response = await app.request(issuePath, { method: "POST", headers: deviceHeaders(key) });
    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    return DesktopSessionCodeSchema.parse(await response.json()).code;
  }

  function redeem(code: string, headers?: HeadersInit) {
    return app.request(`${redeemPath}?code=${code}`, { headers });
  }

  function expectExpired(response: Response) {
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(expiredPath);
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  }

  beforeAll(async () => {
    scratch = await createScratchDatabase();
    db = scratch.handle.db;
    await migrate(db, { migrationsFolder });
    owner = await person("owner");
  });

  beforeEach(() => {
    now = Date.now();
    app = providerApp();
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  test("only a device credential can issue a code", async () => {
    const browserResponse = await app.request(issuePath, { method: "POST", headers: browser(owner) });
    expect(browserResponse.status).toBe(404);
    expect(await browserResponse.json()).toEqual({ error: "not_found" });

    const key = await device(owner);
    await issue(key.key);
  });

  test("consumes a digest once, sets the standard cookie, and revokes the linked browser session with the device", async () => {
    const member = await person("member");
    const { key, id } = await device(member);
    const code = await issue(key);
    const head = await app.request(`${redeemPath}?code=${code}`, { method: "HEAD" });
    expect(head.status).toBe(405);
    expect(head.headers.get("set-cookie")).toBeNull();
    const [binding] = await db.select().from(desktopSessionCodes).where(eq(desktopSessionCodes.deviceId, id));
    expect(binding).toMatchObject({ userId: member, deviceId: id, expiresAt: new Date(now + 60_000) });
    expect(binding?.codeHash).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(binding)).not.toContain(code);

    const logs = captureLogs();
    let cookie: string;
    try {
      const responses = await Promise.all([redeem(code, { "x-request-id": code }), redeem(code)]);
      const signedIn = responses.filter((response) => response.headers.get("location") === "/");
      expect(signedIn).toHaveLength(1);
      expectExpired(responses.find((response) => response !== signedIn[0])!);
      const response = signedIn[0]!;
      expect(response.status).toBe(303);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
      expect(response.headers.get("x-request-id")).not.toBe(code);
      const sessionCookie = response.headers.getSetCookie().find((value) => value.startsWith("__Secure-ownbot.session_token="))!;
      expect(sessionCookie).toMatch(/; HttpOnly(?:;|$)/i);
      expect(sessionCookie).toMatch(/; Secure(?:;|$)/i);
      expect(sessionCookie).toMatch(/; SameSite=Lax(?:;|$)/i);
      expect(sessionCookie).toMatch(/; Path=\/(?:;|$)/i);
      expect(sessionCookie).toMatch(/; Max-Age=604800(?:;|$)/i);
      cookie = sessionCookie.split(";")[0]!;
      expect(logs.output()).not.toContain(code);
    } finally {
      logs.restore();
    }

    const [session] = await db.select().from(sessions).where(eq(sessions.deviceId, id));
    expect(session).toMatchObject({ userId: member, deviceId: id, authEpoch: 3 });
    expect(Math.abs(session!.expiresAt.getTime() - session!.createdAt.getTime() - 604_800_000)).toBeLessThan(1_000);
    const me = await app.request("/api/me", { headers: { cookie } });
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({ user: { id: member, role: "member" } });

    expect((await app.request("/api/me/devices/current", { method: "DELETE", headers: deviceHeaders(key) })).status).toBe(204);
    expect((await app.request("/api/me", { headers: { cookie } })).status).toBe(401);
    expect(await db.select().from(sessions).where(eq(sessions.deviceId, id))).toHaveLength(0);
    expect((await app.request("/api/me", { headers: browser(member) })).status).toBe(200);
  });

  test("a bodiless sign-out from a desktop session, as a proxy forwards it, revokes the desktop's device key", async () => {
    const member = await person("member");
    const { key, id } = await device(member);
    const response = await redeem(await issue(key));
    const cookie = response.headers.getSetCookie().find((value) => value.startsWith("__Secure-ownbot.session_token="))!.split(";")[0]!;
    // Behind the edge proxy a POST without a body reaches the server with `content-length: 0` and an empty body stream.
    const out = await app.request("/api/auth/sign-out", { method: "POST", headers: { cookie, origin, "content-length": "0" }, body: "" });
    expect(out.status).toBe(200);
    expect(await db.select().from(sessions).where(eq(sessions.deviceId, id))).toHaveLength(0);
    expect((await app.request("/api/me", { headers: deviceHeaders(key) })).status).toBe(401);
  });

  test("rejects malformed and unknown codes and expires a code at sixty seconds", async () => {
    const { key } = await device(owner);
    const code = await issue(key);
    expectExpired(await redeem("short"));
    expectExpired(await redeem(crypto.randomUUID().replaceAll("-", "").padEnd(43, "x")));
    expectExpired(await app.request(`${redeemPath}?code=${code}&code=${code}`));
    now += 60_000;
    expectExpired(await redeem(code));
    const expired = await app.request(expiredPath);
    expect(expired.status).toBe(410);
    expect(await expired.text()).toBe("Sign-in link expired");
  });

  test.each(["revoked device", "offboarded member", "changed admission"])("refuses to redeem after %s", async (reason) => {
    const member = await person("member");
    const { key, id } = await device(member);
    const code = await issue(key);
    if (reason === "offboarded member") {
      expect(await revokeUserAccess(db, { userId: member, revokedBy: owner })).toBe(true);
    } else if (reason === "revoked device") {
      const response = await app.request("/api/me/devices/current", { method: "DELETE", headers: deviceHeaders(key) });
      expect(response.status).toBe(204);
    } else {
      app = providerApp(["different.example.test"]);
    }
    expectExpired(await redeem(code));
    expect(await db.select().from(sessions).where(eq(sessions.deviceId, id))).toHaveLength(0);
  });
});

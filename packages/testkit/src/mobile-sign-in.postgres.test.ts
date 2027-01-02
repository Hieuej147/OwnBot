/// <reference lib="es2024.promise" />

import { HostDeviceCreatedSchema, MobileSignInPendingSchema, MobileSignInReturnSchema } from "@ownbot/contracts";
import {
  auditEvents, createDb, exchangeMobileSignIn, hostDeviceKeys, mobileSignInRequests, purgeExpiredMobileSignIns, revokeUserAccess,
  sessions, users, type Db,
} from "@ownbot/db";
import { createScratchDatabase, migrationsFolder, type ScratchDatabase } from "@ownbot/db/migration-test-db";
import { captureLogs } from "@ownbot/runner/logging/memory-sink.ts";
import { createApp } from "@ownbot/server";
import { eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { asUser, createAgentHarness, signInAs, type AgentHarness } from "./harness.ts";
import { TEST_ORIGIN } from "./test-auth-env.ts";

const publicPath = "/api/device-sign-in";
const decisionPath = "/api/me/devices/sign-in/decision";
const detailsPath = "/api/me/devices/sign-in/request";
const jsonRequest = (body: unknown, headers?: Record<string, string>) => ({
  method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
});

describe.skipIf(process.env.VERIFY_DATABASE !== "1")("mobile sign-in", () => {
  let scratch: ScratchDatabase;
  let harness: AgentHarness;
  let approver: string;
  let otherPerson: string;

  async function person(role: "owner" | "member") {
    const [row] = await harness.db.insert(users).values({ email: `${crypto.randomUUID()}@example.test` }).returning({ id: users.id });
    await signInAs(harness.db, row!.id, role);
    return row!.id;
  }

  beforeAll(async () => {
    scratch = await createScratchDatabase();
    await migrate(scratch.handle.db, { migrationsFolder });
    harness = createAgentHarness({ database: scratch.handle });
    approver = await person("owner");
    otherPerson = await person("member");
  });

  afterAll(async () => {
    await harness?.close();
    await scratch?.drop();
  });

  const post = (path: string, body: unknown, headers?: Record<string, string>) =>
    harness.app.request(path, jsonRequest(body, headers));
  const exchange = (code: string, verifier: string, headers?: Record<string, string>) =>
    post(`${publicPath}/exchange`, { code, verifier }, headers);
  const devices = (name: string) => harness.db.select().from(hostDeviceKeys).where(eq(hostDeviceKeys.name, name));

  async function begin(name: string) {
    const response = await post(`${publicPath}/begin`, { name });
    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toBe("no-store");
    return MobileSignInPendingSchema.parse(await response.json());
  }

  async function decide(flowId: string, userId = approver, decision: "allow" | "cancel" = "allow") {
    const response = await post(decisionPath, { flowId, decision }, asUser(userId));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    return MobileSignInReturnSchema.parse(await response.json()).code;
  }

  async function expectUnavailable(response: Response) {
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "not_found" });
  }

  test("redeems once for the browser identity and stores only digests", async () => {
    const name = "Single-use phone";
    const pending = await begin(name);
    expect(await (await post(detailsPath, { flowId: pending.flowId }, asUser(approver))).json()).toEqual({ name });
    const code = await decide(pending.flowId);
    const row = await harness.db.query.mobileSignInRequests.findFirst({ where: eq(mobileSignInRequests.id, pending.flowId) });
    expect(row?.codeHash).toMatch(/^[a-f0-9]{64}$/);
    expect(row?.verifierHash).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(row).includes(code) || JSON.stringify(row).includes(pending.verifier)).toBe(false);

    const beforeExchange = Date.now();
    const response = await exchange(code, pending.verifier);
    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const device = HostDeviceCreatedSchema.parse(await response.json());
    expect(device).toMatchObject({ name, userId: approver, kind: "device" });
    const issuedAt = Date.parse(device.expiresAt) - 90 * 86_400_000;
    expect(issuedAt).toBeGreaterThanOrEqual(beforeExchange);
    expect(issuedAt).toBeLessThanOrEqual(Date.now());
    expect(await (await harness.app.request("/api/me", { headers: { Authorization: `Bearer ${device.key}` } })).json())
      .toMatchObject({ user: { id: approver } });
    await expectUnavailable(await exchange(code, pending.verifier));
    const keys = await devices(name);
    expect(keys).toHaveLength(1);
    expect(keys[0]?.keyHash).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(keys).includes(device.key)).toBe(false);
    expect((await harness.db.select().from(auditEvents).where(eq(auditEvents.userId, approver))).map(({ eventType }) => eventType))
      .toEqual(expect.arrayContaining(["session.mobile_sign_in_approved", "session.device_key_created"]));
  });

  test("two transactions released together create exactly one device key", async () => {
    const name = "Concurrent phone";
    const pending = await begin(name);
    const code = await decide(pending.flowId);
    const competitor = createDb(scratch.url);
    const bothEntered = Promise.withResolvers<void>();
    const startExchange = Promise.withResolvers<void>();
    let entered = 0;
    const attempts = [harness.db, competitor.db].map((db) => {
      const racingDb = Object.create(db) as Db;
      racingDb.transaction = (operation, config) => db.transaction(async (tx) => {
        if (++entered === 2) bothEntered.resolve();
        await startExchange.promise;
        return operation(tx);
      }, config);
      return exchangeMobileSignIn(racingDb, code, pending.verifier);
    });
    try {
      await Promise.race([bothEntered.promise, ...attempts.map((result) => result.then(() => {
        throw new Error("Exchange finished before both transactions reached the barrier");
      }))]);
      startExchange.resolve();
      const results = await Promise.all(attempts);
      expect(results.filter(Boolean)).toHaveLength(1);
      expect(results.filter((result) => result === undefined)).toHaveLength(1);
      expect(await devices(name)).toHaveLength(1);
    } finally {
      startExchange.resolve();
      await Promise.allSettled(attempts);
      await competitor.close();
    }
  });

  test("wrong verifier and expired code return the same hidden response and expired rows are purged", async () => {
    const name = "Expired phone";
    const pending = await begin(name);
    const code = await decide(pending.flowId);
    await expectUnavailable(await exchange(code, "x".repeat(43)));
    await harness.db.update(mobileSignInRequests).set({ expiresAt: new Date(0) }).where(eq(mobileSignInRequests.id, pending.flowId));
    await expectUnavailable(await exchange(code, pending.verifier));
    expect(await devices(name)).toHaveLength(0);
    await purgeExpiredMobileSignIns(harness.db);
    expect(await harness.db.query.mobileSignInRequests.findFirst({ where: eq(mobileSignInRequests.id, pending.flowId) })).toBeUndefined();
  });

  test("cancelling in the browser or on the phone leaves no redeemable code", async () => {
    const browser = await begin("Browser cancelled");
    const cancelledCode = await decide(browser.flowId, approver, "cancel");
    await expectUnavailable(await exchange(cancelledCode, browser.verifier));
    await expectUnavailable(await post(decisionPath, { flowId: browser.flowId, decision: "allow" }, asUser(approver)));

    const phone = await begin("Phone cancelled");
    const approved = await decide(phone.flowId);
    expect((await post(`${publicPath}/cancel`, phone)).status).toBe(204);
    await expectUnavailable(await exchange(approved, phone.verifier));
    expect(await devices("Browser cancelled")).toHaveLength(0);
    expect(await devices("Phone cancelled")).toHaveLength(0);
  });

  test.each(["session ended", "access revoked"])("refuses exchange when the approving person's %s", async (change) => {
    const userId = await person("member");
    const pending = await begin(change);
    const code = await decide(pending.flowId, userId);
    if (change === "access revoked") {
      expect(await revokeUserAccess(harness.db, { userId, revokedBy: approver })).toBe(true);
    } else {
      await harness.db.delete(sessions).where(eq(sessions.userId, userId));
      await signInAs(harness.db, userId);
    }
    await expectUnavailable(await exchange(code, pending.verifier));
    expect(await devices(change)).toHaveLength(0);
  });

  test("a second browser identity cannot replace the approval or claim its key", async () => {
    const pending = await begin("Owned approval");
    const code = await decide(pending.flowId);
    await expectUnavailable(await post(decisionPath, { flowId: pending.flowId, decision: "allow" }, asUser(otherPerson)));
    const another = await begin("Another person's phone");
    await decide(another.flowId, otherPerson);
    await expectUnavailable(await exchange(code, another.verifier, asUser(otherPerson)));
    const response = await exchange(code, pending.verifier, asUser(otherPerson));
    expect(response.status).toBe(201);
    expect(HostDeviceCreatedSchema.parse(await response.json()).userId).toBe(approver);
  });

  test("approval requires a browser cookie and trusted origin, and credentials stay out of logs", async () => {
    const logs = captureLogs();
    try {
      const manual = HostDeviceCreatedSchema.parse(await (await post("/api/me/devices", { name: "Existing key" }, asUser(approver))).json());
      const pending = await begin("Browser approval required");
      const choice = { flowId: pending.flowId, decision: "allow" };
      expect((await post(decisionPath, choice, { origin: TEST_ORIGIN })).status).toBe(401);
      expect((await post(decisionPath, choice, { ...asUser(approver), authorization: `Bearer ${manual.key}` })).status).toBe(403);
      const foreign = await post(decisionPath, choice, { ...asUser(approver), origin: "https://untrusted.example" });
      expect(foreign.status).toBe(403);
      expect(await foreign.json()).toEqual({ error: "origin_refused" });
      expect(await devices("Browser approval required")).toHaveLength(0);

      const code = await decide(pending.flowId);
      const device = HostDeviceCreatedSchema.parse(await (await exchange(code, pending.verifier)).json());
      const replay = await exchange(code, pending.verifier, { "x-request-id": code });
      expect(replay.headers.get("x-request-id") === code).toBe(false);
      await expectUnavailable(replay);
      await expectUnavailable(await post(`${publicPath}/exchange`, { code, verifier: pending.verifier, [manual.key]: true }));
      expect(logs.events.some(({ event }) => event === "http.request_refused")).toBe(true);
      const output = logs.output();
      expect([code, pending.verifier, device.key, manual.key].some((credential) => output.includes(credential))).toBe(false);
    } finally {
      logs.restore();
    }
  });

  test("public requests are bounded and browser sign-in is unavailable in single-user mode", async () => {
    const noProvider = createApp({ db: harness.db, auth: { mode: "single_user", trustedOrigins: [TEST_ORIGIN] } });
    await expectUnavailable(await noProvider.request(`${publicPath}/begin`, jsonRequest({ name: "No provider" })));
    expect((await post(`${publicPath}/begin`, { name: "x".repeat(1025) })).status).toBe(413);
  });
});

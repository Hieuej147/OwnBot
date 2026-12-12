import { randomUUID } from "node:crypto";
import { auditEvents, deleteUsersByIds, websiteLogins } from "@ownbot/db";
import { createWebsiteLoginStore } from "@ownbot/runner/services/website-logins.ts";
import { and, eq } from "drizzle-orm";
import { describe, expect, onTestFinished, test } from "vitest";
import { asUser, createAgentHarness, seededBotId, seedActor } from "./harness.ts";

describe.skipIf(process.env.VERIFY_DATABASE !== "1")("website login storage", () => {
  test("isolates metadata and sealed values by owner and bot, audits changes and revokes a deleted login", async () => {
    const key = randomUUID();
    const { app, db, close } = createAgentHarness({ websiteLogins: (db) => createWebsiteLoginStore(db, key) });
    const users: string[] = [];
    onTestFinished(async () => {
      try { await deleteUsersByIds(db, users); } finally { await close(); }
    });
    const userId = await seedActor(db);
    const other = await seedActor(db);
    users.push(userId, other);
    const botId = await seededBotId(app, userId);
    const otherBot = await seededBotId(app, other);
    const scope = { userId, botId };
    const base = `/api/bots/${botId}/sandbox/website-logins`;
    const api = (actor: string, method: string, suffix = "", body?: unknown) => app.request(`${base}${suffix}`, {
      method, headers: { ...asUser(actor), "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const sentinel = `test-${randomUUID()}`;
    const body = { name: "example_login", origin: "https://auth.example.test", fields: [
      { label: "Email", hidden: false, value: "test@example.test" },
      { label: "Password", hidden: true, value: sentinel },
    ] };
    expect((await api(other, "POST", "", {})).status).toBe(404);
    expect((await api(userId, "POST", "", { ...body, origin: "http://auth.example.test" })).status).toBe(400);
    const created = await api(userId, "POST", "", body);
    expect(created.status).toBe(201);
    expect(created.headers.get("cache-control")).toBe("no-store");
    const wire = await created.text();
    const { login } = JSON.parse(wire);
    expect(wire).not.toContain(sentinel);
    expect(wire).not.toContain("ciphertext");
    expect(login).toMatchObject({ name: body.name, origin: body.origin, fields: [{ label: "Email", hidden: false }, { label: "Password", hidden: true }] });
    const path = `/${login.id}`;
    for (const [actor, suffix] of [[other, ""], [other, path], [userId, "/invalid"], [userId, `/${randomUUID()}`]]) {
      const response = await api(actor!, "GET", suffix);
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "not_found" });
    }
    expect((await api(other, "PUT", path, {})).status).toBe(404);
    expect((await api(other, "DELETE", path)).status).toBe(404);
    expect((await api(userId, "POST", "", body)).status).toBe(409);
    expect(await (await api(userId, "GET")).json()).toEqual({ logins: [login] });
    expect(await (await api(userId, "GET", path)).json()).toEqual({ login });

    const store = createWebsiteLoginStore(db, key);
    expect(await store.fill(scope, body.name, "password")).toEqual({ origin: body.origin, hidden: true, value: sentinel });
    expect(await store.fill(scope, body.name, "username")).toEqual({ origin: body.origin, hidden: false, value: "test@example.test" });
    await expect(store.fill({ userId, botId: otherBot }, body.name, "password")).rejects.toMatchObject({ code: "not_found" });
    const filter = and(eq(websiteLogins.userId, userId), eq(websiteLogins.botId, botId), eq(websiteLogins.id, login.id));
    const [stored] = await db.select().from(websiteLogins).where(filter);
    expect(stored?.ciphertext).toMatch(/^v2:/);
    expect(JSON.stringify(stored)).not.toContain(sentinel);
    await db.update(websiteLogins).set({ origin: "https://redirect.example.test" }).where(filter);
    await expect(store.fill(scope, body.name, "password")).rejects.toMatchObject({ code: "secrets_unavailable" });
    await db.update(websiteLogins).set({ origin: body.origin }).where(filter);

    const rotated = `test-${randomUUID()}`;
    expect((await api(userId, "PUT", path, { fields: [{ label: "Password", hidden: true, value: rotated }] })).status).toBe(200);
    expect(await store.fill(scope, body.name, "password")).toMatchObject({ value: rotated });
    expect((await api(userId, "DELETE", path)).status).toBe(204);
    await expect(store.fill(scope, body.name, "password")).rejects.toMatchObject({ code: "not_found" });
    const audit = await db.select().from(auditEvents).where(and(eq(auditEvents.userId, userId), eq(auditEvents.botId, botId), eq(auditEvents.eventType, "secret.changed")));
    expect(audit.map(({ action }) => action).sort()).toEqual(["website_login.create", "website_login.delete", "website_login.rotate"]);
    expect(JSON.stringify(audit)).not.toContain(sentinel);
    expect(JSON.stringify(audit)).not.toContain(rotated);
  });
});

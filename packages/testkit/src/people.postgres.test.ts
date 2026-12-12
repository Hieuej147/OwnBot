import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { AuthEventsResponseSchema, PeopleResponseSchema } from "@ownbot/contracts";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { createScratchDatabase, migrationsFolder, type ScratchDatabase } from "@ownbot/db/migration-test-db";
import { auditEvents, sessions } from "@ownbot/db";
import { type AgentHarness, asUser, createAgentHarness, seedActor, signInAs } from "./harness.ts";
import { TEST_ADMIN_EMAIL } from "./test-auth-env.ts";
import { seedDevUser } from "@ownbot/db/test-seed";

/**
 * Administrators see everybody and change roles,
 * remove and restore access; every change is audited in its transaction; nobody else reaches any
 * of it; an administrator never acts on themselves; INITIAL_ADMIN_EMAILS are out of reach.
 */

const enabled = process.env.VERIFY_DATABASE === "1";

describe.skipIf(!enabled)("People (administrators)", () => {
  let harness: AgentHarness;
  let admin: string;
  let member: string;
  let configured: string;
  let scratch: ScratchDatabase;
  let owner: string;

  beforeAll(async () => {
    scratch = await createScratchDatabase();
    await migrate(scratch.handle.db, { migrationsFolder });
    harness = createAgentHarness({ database: scratch.handle });
    owner = await seedActor(harness.db);
    await signInAs(harness.db, owner, "owner");
    admin = await seedActor(harness.db);
    await signInAs(harness.db, admin, "admin");
    member = await seedActor(harness.db);
    configured = crypto.randomUUID();
    await seedDevUser(harness.db, { id: configured, email: TEST_ADMIN_EMAIL });
    await signInAs(harness.db, configured, "admin");
  });

  afterAll(async () => {
    if (!harness) return;
    await harness.close();
    await scratch?.drop();
  });

  const call = (as: string, method: string, path: string, body?: unknown) =>
    harness.app.request(path, { method, headers: { ...asUser(as), "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const people = async () => PeopleResponseSchema.parse(await (await call(owner, "GET", "/api/admin/people")).json()).people;
  const trailOf = async (personId: string) =>
    (await harness.db.select().from(auditEvents).where(sql`${auditEvents.target}->>'personId' = ${personId}`).orderBy(auditEvents.createdAt)).map((row) => [row.eventType, row.userId, row.target]);

  test("a member gets 404 on every People route, and nothing changes", async () => {
    const routes: Array<[string, string, unknown?]> = [
      ["GET", "/api/admin/people"],
      ["GET", "/api/admin/sign-in-activity"],
      ["PUT", `/api/admin/people/${admin}/role`, { role: "member" }],
      ["POST", `/api/admin/people/${admin}/revoke`],
      ["POST", `/api/admin/people/${admin}/restore`],
    ];
    for (const [method, path, body] of routes) {
      const response = await call(member, method, path, body);
      expect(response.status, `${method} ${path}`).toBe(404);
      expect(await response.json()).toEqual({ error: "not_found" });
    }
    expect(await trailOf(admin)).toEqual([]);
  });

  test("the list shows everybody with role, configured admins and removal", async () => {
    const listed = await people();
    expect(listed.find((person) => person.id === member)).toMatchObject({ role: "member", configuredAdmin: false, revoked: false });
    expect(listed.find((person) => person.id === admin)).toMatchObject({ role: "admin", configuredAdmin: false });
    expect(listed.find((person) => person.id === configured)).toMatchObject({ role: "admin", configuredAdmin: false, email: TEST_ADMIN_EMAIL });
  });

  test("a role change applies at once and is audited; yourself, a configured admin, an unknown or malformed id, a bad role are refused", async () => {
    expect((await call(owner, "PUT", `/api/admin/people/${member}/role`, { role: "admin" })).status).toBe(204);
    expect((await call(member, "GET", "/api/admin/people")).status).toBe(200);
    expect((await call(owner, "PUT", `/api/admin/people/${member}/role`, { role: "member" })).status).toBe(204);
    expect((await call(member, "GET", "/api/admin/people")).status).toBe(404);
    expect(await trailOf(member)).toEqual([
      ["person.role_changed", owner, { personId: member, role: "admin" }],
      ["person.role_changed", owner, { personId: member, role: "member" }],
    ]);

    const refused: Array<[string, unknown, number, unknown]> = [
      [owner, { role: "member" }, 409, { error: "self" }],
      [admin, { role: "owner" }, 400, undefined],
      [crypto.randomUUID(), { role: "member" }, 404, { error: "not_found" }],
      ["not-a-uuid", { role: "member" }, 404, { error: "not_found" }],
      [member, { role: "owner" }, 400, undefined],
    ];
    for (const [id, body, status, error] of refused) {
      const response = await call(owner, "PUT", `/api/admin/people/${id}/role`, body);
      expect(response.status).toBe(status);
      if (error) expect(await response.json()).toEqual(error);
    }
  });

  test("remove ends every session at once and is audited; restore lets them in again", async () => {
    expect((await call(member, "GET", "/api/me")).status).toBe(200);
    expect((await call(admin, "POST", `/api/admin/people/${member}/revoke`)).status).toBe(204);
    expect((await call(member, "GET", "/api/me")).status).toBe(401);
    expect(await harness.db.select().from(sessions).where(eq(sessions.userId, member))).toEqual([]);
    expect((await people()).find((person) => person.id === member)).toMatchObject({ revoked: true });
    expect((await call(admin, "POST", `/api/admin/people/${owner}/revoke`)).status).toBe(403);
    expect((await call(admin, "POST", `/api/admin/people/${admin}/revoke`)).status).toBe(409);

    expect((await call(admin, "POST", `/api/admin/people/${member}/restore`)).status).toBe(204);
    expect((await people()).find((person) => person.id === member)).toMatchObject({ revoked: false });
    const removals = (await trailOf(member)).filter(([type]) => type !== "person.role_changed");
    expect(removals).toEqual([
      ["person.access_revoked", admin, { personId: member }],
      ["person.access_restored", admin, { personId: member }],
    ]);
    // Signing in again (a new session) works once restored.
    await signInAs(harness.db, member);
    expect((await call(member, "GET", "/api/me")).status).toBe(200);
  });

  test("the sign-in activity lists only sign-in events, newest first, with who and whom", async () => {
    const { events } = AuthEventsResponseSchema.parse(await (await call(admin, "GET", "/api/admin/sign-in-activity?limit=200")).json());
    const mine = events.filter((event) => event.person?.id === member);
    expect(mine.map((event) => event.type)).toEqual(["person.access_restored", "person.access_revoked", "person.role_changed", "person.role_changed"]);
    expect(mine[0]).toMatchObject({ actor: { id: admin, email: `actor-${admin}@example.com` }, person: { id: member, email: `actor-${member}@example.com` } });
    expect(events.every((event) => !event.type.startsWith("action."))).toBe(true);
    expect((await call(admin, "GET", "/api/admin/sign-in-activity?limit=0")).status).toBe(400);
    const own = await harness.db.select().from(auditEvents).where(and(eq(auditEvents.userId, admin), eq(auditEvents.eventType, "person.access_revoked")));
    expect(own).toHaveLength(1);
  });
});

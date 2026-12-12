import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { sql } from "drizzle-orm";
import type { DatabaseHandle } from "./client.ts";
import { type ScratchDatabase, applyMigrationsBefore, applyMigrationsThrough, createScratchDatabase } from "./migration-test-db.ts";
import { DEV_USER_ID } from "./seed.ts";

/**
 * 0070 adds better-auth's tables and nullable user
 * columns, 0071 fills them for users that existed before sign-in did (and gives each the role
 * "user"), 0072 makes them NOT NULL. Applied to a throwaway database holding two owners' bots and
 * threads, and the dev user, written under the 0069 schema: every row stays its owner's.
 */
const enabled = process.env.VERIFY_DATABASE === "1";
/** 0000–0069: the schema before sign-in. */
const MIGRATIONS_BEFORE_AUTH = 70;

describe.skipIf(!enabled)("auth tables and user columns on existing data", () => {
  let scratch: ScratchDatabase;
  let handle: DatabaseHandle;
  const userA = crypto.randomUUID();
  const userB = crypto.randomUUID();
  const botA = crypto.randomUUID();
  const botB = crypto.randomUUID();
  const threadA = crypto.randomUUID();
  const created = new Date("2026-01-02T03:04:05.000Z");
  const createdAt = created.toISOString();

  beforeAll(async () => {
    scratch = await createScratchDatabase();
    handle = scratch.handle;
    await applyMigrationsBefore(handle, MIGRATIONS_BEFORE_AUTH);
    const { db } = handle;
    await db.execute(sql`
      insert into users (id, email, created_at) values
        (${userA}, ${`${userA}@example.com`}, ${createdAt}), (${userB}, ${`${userB}@example.com`}, ${createdAt}), (${DEV_USER_ID}, 'dev@example.com', ${createdAt})
    `);
    await db.execute(sql`insert into bots (id, user_id, name, is_default) values (${botA}, ${userA}, 'A', true), (${botB}, ${userB}, 'B', true)`);
    await db.execute(sql`insert into threads (id, user_id, bot_id) values (${threadA}, ${userA}, ${botA})`);
    await applyMigrationsThrough(handle, 74);
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  test("existing users are filled (not verified, updated = created, no name) and each gets the role user", async () => {
    const rows = await handle.db.execute<{ id: string; email_verified: boolean; updated_at: Date; name: string | null; roles: string[] }>(sql`
      select u.id, u.email_verified, u.updated_at, u.name, array(select role from user_roles r where r.user_id = u.id order by role) as roles
      from users u where u.id in (${userA}, ${userB}, ${DEV_USER_ID}) order by u.id
    `);
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row.email_verified).toBe(false);
      expect(new Date(row.updated_at).toISOString()).toBe(created.toISOString());
      expect(row.name).toBeNull();
      expect(row.roles).toEqual(["user"]);
    }
  });

  test("bots and threads stay their owners'; the dev user keeps its id", async () => {
    const bots = await handle.db.execute<{ id: string; user_id: string }>(sql`select id, user_id from bots where id in (${botA}, ${botB}) order by user_id`);
    expect(new Map(bots.map((bot) => [bot.id, bot.user_id]))).toEqual(new Map([[botA, userA], [botB, userB]]));
    const [thread] = await handle.db.execute<{ user_id: string }>(sql`select user_id from threads where id = ${threadA}`);
    expect(thread?.user_id).toBe(userA);
    expect(await handle.db.execute(sql`select 1 from users where id = ${DEV_USER_ID}`)).toHaveLength(1);
  });

  test("the new constraints hold: NOT NULL with defaults, one role per (user, role) from the closed set, sessions go with their user", async () => {
    const { db } = handle;
    const fresh = crypto.randomUUID();
    await db.execute(sql`insert into users (id, email) values (${fresh}, ${`${fresh}@example.com`})`);
    const [row] = await db.execute<{ email_verified: boolean; updated_at: Date | null }>(sql`select email_verified, updated_at from users where id = ${fresh}`);
    expect(row?.email_verified).toBe(false);
    expect(row?.updated_at).not.toBeNull();
    const refused = [
      sql`update users set email_verified = null where id = ${fresh}`,
      sql`insert into user_roles (user_id, role) values (${fresh}, 'owner')`,
      sql`insert into user_roles (user_id, role) values (${userA}, 'user')`,
      sql`insert into sessions (user_id, token, expires_at) values (${crypto.randomUUID()}, 't-orphan', now())`,
    ];
    for (const statement of refused) await expect(db.execute(statement)).rejects.toThrow();
    await db.execute(sql`insert into sessions (user_id, token, expires_at) values (${fresh}, ${`t-${fresh}`}, now() + interval '1 day')`);
    await db.execute(sql`delete from users where id = ${fresh}`);
    expect(await db.execute(sql`select 1 from sessions where user_id = ${fresh}`)).toHaveLength(0);
  });

  test("0073: sign-in events belong to no bot and stand alone; any other bot-less row is still refused", async () => {
    const { db } = handle;
    const row = (type: string, initiator: string, decision: string, source: string, carriedOut: boolean, botId: string | null) => sql`
      insert into audit_events (user_id, bot_id, initiator_kind, event_type, action, intent, decision, decision_source, carried_out, target)
      values (${userA}, ${botId}, ${initiator}, ${type}, ${type}, 'write', ${decision}, ${source}, ${carriedOut}, ${JSON.stringify({ personId: userA })}::jsonb)`;
    await db.execute(row("session.signed_in", "person", "allow", "user_request", true, null));
    await db.execute(row("session.refused", "person", "deny", "user_request", false, null));
    await db.execute(row("person.admin_by_configuration", "system", "allow", "configuration", true, null));
    for (const type of ["person.role_changed", "person.access_revoked", "person.access_restored"]) await db.execute(row(type, "person", "allow", "user_request", true, null));
    await expect(db.execute(row("action.decided", "person", "allow", "default", true, null))).rejects.toThrow();
    await expect(db.execute(row("session.unknown", "person", "allow", "user_request", true, null))).rejects.toThrow();
  });
});

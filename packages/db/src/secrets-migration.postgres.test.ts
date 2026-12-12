import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { type ScratchDatabase, applyMigrationsBefore, createScratchDatabase, migrationsFolder } from "./migration-test-db.ts";

/**
 * Migration 0031 (secrets), applied to a throwaway database holding rows of the 0030 schema: the
 * tightened and replaced audit checks accept every kind of row already written, and servers stay as
 * they were, with no secret and the same revision.
 */

const enabled = process.env.VERIFY_DATABASE === "1";
/** 0000–0030: the schema before 0031. */
const MIGRATIONS_BEFORE_SECRETS = 31;

describe.skipIf(!enabled)("migration 0031_secrets", () => {
  let scratch: ScratchDatabase;
  const userId = crypto.randomUUID();
  const botId = crypto.randomUUID();
  const serverId = crypto.randomUUID();
  const decidedId = crypto.randomUUID();

  beforeAll(async () => {
    scratch = await createScratchDatabase();
    await applyMigrationsBefore(scratch.handle, MIGRATIONS_BEFORE_SECRETS);
    const { db } = scratch.handle;
    await db.execute(sql`insert into users (id, email) values (${userId}, ${`${userId}@example.com`})`);
    await db.execute(sql`
      insert into mcp_servers (id, user_id, slug, name, transport, endpoint, revision)
      values (${serverId}, ${userId}, 'docs', 'Docs', 'sse', 'https://mcp.example/sse', 3)`);
    await db.execute(sql`
      insert into audit_events (id, user_id, bot_id, initiator_kind, event_type, action, intent, decision, decision_source, carried_out)
      values (${decidedId}, ${userId}, ${botId}, 'person', 'action.decided', 'mcp__docs__x', 'write', 'ask', 'ask', false)`);
    await db.execute(sql`
      insert into audit_events (user_id, bot_id, initiator_kind, event_type, action, intent, decision, decision_source, carried_out, decided_event_id)
      values (${userId}, ${botId}, 'person', 'action.approved', 'mcp__docs__x', 'write', 'allow', 'approval', false, ${decidedId})`);
    await migrate(db, { migrationsFolder });
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  test("a server keeps its revision and has no secret", async () => {
    const rows = await scratch.handle.db.execute(sql`select revision, secret_id, secret_header from mcp_servers where id = ${serverId}`);
    expect(rows).toEqual([{ revision: 3, secret_id: null, secret_header: null }]);
  });

  test("audit rows stay, each with its bot", async () => {
    const rows = await scratch.handle.db.execute(sql`select event_type, bot_id from audit_events where user_id = ${userId} order by event_type`);
    expect(rows).toEqual([
      { event_type: "action.approved", bot_id: botId },
      { event_type: "action.decided", bot_id: botId },
    ]);
  });

  test("the checks still refuse what they refused: a decision pointing at another, an answer pointing at none", async () => {
    const { db } = scratch.handle;
    const refused = (decided: string | null, type: string) =>
      db.execute(sql`
        insert into audit_events (user_id, bot_id, initiator_kind, event_type, action, intent, decision, decision_source, carried_out, decided_event_id)
        values (${userId}, ${botId}, 'person', ${type}, 'x', 'write', 'allow', 'approval', false, ${decided})`);
    await expect(refused(decidedId, "action.decided")).rejects.toMatchObject({ cause: { constraint_name: "audit_events_decided_event_check" } });
    await expect(refused(null, "action.approved")).rejects.toMatchObject({ cause: { constraint_name: "audit_events_decided_event_check" } });
    await expect(refused(decidedId, "secret.changed")).rejects.toMatchObject({ cause: { constraint_name: "audit_events_decided_event_check" } });
  });

  test("a user with a server sending a secret can be deleted whichever cascade fires first; the secret alone cannot", async () => {
    const { db } = scratch.handle;
    const firstCascade = async () => {
      const [row] = await db.execute<{ conname: string }>(sql`
        select c.conname from pg_trigger t join pg_constraint c on c.oid = t.tgconstraint
        where t.tgrelid = 'users'::regclass and c.conname in ('mcp_servers_user_id_users_id_fk', 'secrets_user_id_users_id_fk')
        order by t.tgname limit 1`);
      return row!.conname;
    };
    const seed = async () => {
      const owner = crypto.randomUUID();
      const secret = crypto.randomUUID();
      await db.execute(sql`insert into users (id, email) values (${owner}, ${`${owner}@example.com`})`);
      await db.execute(sql`
        insert into secrets (id, user_id, name, ciphertext)
        values (${secret}, ${owner}, 'key', 'v2:x')`);
      await db.execute(sql`
        insert into mcp_servers (user_id, slug, name, transport, endpoint, secret_id, secret_header)
        values (${owner}, 'docs', 'Docs', 'sse', 'https://mcp.example/sse', ${secret}, 'X-Key')`);
      return { owner, secret };
    };
    const expectDeletes = async () => {
      const { owner, secret } = await seed();
      await expect(db.execute(sql`delete from secrets where id = ${secret}`)).rejects.toMatchObject({
        cause: { constraint_name: "mcp_servers_secret_id_user_id_fk" },
      });
      await db.execute(sql`delete from users where id = ${owner}`);
      expect(await db.execute(sql`select 1 from secrets where id = ${secret}`)).toHaveLength(0);
      expect(await db.execute(sql`select 1 from mcp_servers where user_id = ${owner}`)).toHaveLength(0);
    };

    // As migrated: the older foreign key, so the servers' cascade.
    expect(await firstCascade()).toBe("mcp_servers_user_id_users_id_fk");
    await expectDeletes();

    // Re-created, it gets a newer oid: the secrets' cascade now fires first, as a restore could make it.
    await db.execute(sql`alter table mcp_servers drop constraint mcp_servers_user_id_users_id_fk`);
    await db.execute(sql`alter table mcp_servers add constraint mcp_servers_user_id_users_id_fk foreign key (user_id) references users(id) on delete cascade`);
    expect(await firstCascade()).toBe("secrets_user_id_users_id_fk");
    await expectDeletes();
  });

  test("the audit trail stays append-only", async () => {
    await expect(scratch.handle.db.execute(sql`delete from audit_events where user_id = ${userId}`)).rejects.toMatchObject({
      cause: { message: expect.stringContaining("append-only") },
    });
  });
});

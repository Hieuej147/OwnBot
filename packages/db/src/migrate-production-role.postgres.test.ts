import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createDb, type DatabaseHandle } from "./client.ts";
import { createScratchDatabase, migrationsFolder, type ScratchDatabase } from "./migration-test-db.ts";
import { purgeExpiredAuditEvents } from "./repos/audit.ts";

// Production migrates as the role init-postgres.sh creates: it owns the database and is not a superuser.
describe.skipIf(process.env.VERIFY_DATABASE !== "1")("migrations under the production role", () => {
  const role = `ownbot_role_${crypto.randomUUID().replaceAll("-", "")}`;
  const password = crypto.randomUUID().replaceAll("-", "");
  let admin: DatabaseHandle | undefined;
  let scratch: ScratchDatabase | undefined;
  let app: DatabaseHandle | undefined;

  beforeAll(async () => {
    admin = createDb();
    scratch = await createScratchDatabase();
    const url = new URL(scratch.url);
    await scratch.handle.db.execute(sql`create extension if not exists vector`);
    await admin.db.execute(sql.raw(`create role ${role} login password '${password}'`));
    await admin.db.execute(sql`alter database ${sql.identifier(url.pathname.slice(1))} owner to ${sql.identifier(role)}`);
    url.username = role;
    url.password = password;
    app = createDb(url.toString());
  });

  afterAll(async () => {
    await app?.close();
    await scratch?.drop();
    await admin?.db.execute(sql`drop role if exists ${sql.identifier(role)}`);
    await admin?.close();
  });

  test("a database owner without superuser applies every migration and can run audit retention", async () => {
    const { db } = app!;
    const [current] = await db.execute<{ super: boolean }>(sql`select rolsuper as super from pg_roles where rolname = current_user`);
    expect(current).toEqual({ super: false });
    await migrate(db, { migrationsFolder });

    const user = crypto.randomUUID();
    const bot = crypto.randomUUID();
    const insertExpired = (count: number) => db.execute(sql`
      insert into audit_events (user_id, bot_id, initiator_kind, event_type, action, intent, decision, decision_source, carried_out, created_at)
      select ${user}, ${bot}, 'person', 'action.decided', 'search', 'read', 'deny', 'no_policy', false, now() - interval '40 days'
      from generate_series(1, ${count}::int)
    `);
    await insertExpired(2);
    expect(await purgeExpiredAuditEvents(db, 30)).toEqual({ count: 2, cutoff: expect.any(Date) });

    // The cutoff the purge sets does not outlive it, even inside the caller's transaction.
    await db.transaction(async (tx) => {
      await purgeExpiredAuditEvents(tx, 30);
      const [setting] = await tx.execute<{ value: string | null }>(sql`select current_setting('ownbot.audit_retention_cutoff', true) as value`);
      expect(setting?.value ?? "").toBe("");
    });
  });
});

import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { sql } from "drizzle-orm";
import type { DatabaseHandle } from "./client.ts";
import { type ScratchDatabase, applyMigrationsBefore, applyMigrationsThrough, createScratchDatabase } from "./migration-test-db.ts";

/**
 * Migrations 0060–0062: Composio connections, bot grants and connect flows move to the generic
 * connection tables (connector_id 'composio', app = toolkit) with their ids and revisions, then the old
 * tables go.
 */

const enabled = process.env.VERIFY_DATABASE === "1";
/** 0000–0059: the schema before the move. */
const MIGRATIONS_BEFORE = 60;

describe.skipIf(!enabled)("Composio rows move to the generic connection tables (migrations 0060–0062)", () => {
  let scratch: ScratchDatabase;
  let handle: DatabaseHandle;
  const user = "00000000-0000-4000-8000-0000000000d1";
  const bot = "00000000-0000-4000-8000-0000000000d2";
  const active = "00000000-0000-4000-8000-0000000000d3";
  const revoked = "00000000-0000-4000-8000-0000000000d4";
  const flow = "00000000-0000-4000-8000-0000000000d5";

  beforeAll(async () => {
    scratch = await createScratchDatabase();
    handle = scratch.handle;
    await applyMigrationsBefore(handle, MIGRATIONS_BEFORE);
    await handle.db.execute(sql`insert into users (id, email) values (${user}, 'd1@example.com')`);
    await handle.db.execute(sql`insert into bots (id, user_id, name) values (${bot}, ${user}, 'Bot')`);
    await handle.db.execute(sql`
      insert into composio_connections (id, user_id, toolkit, connected_account_id, status, revision)
      values (${active}, ${user}, 'gmail', 'ca_gmail', 'active', 3), (${revoked}, ${user}, 'github', null, 'revoked', 2)`);
    await handle.db.execute(sql`
      insert into bot_composio_toolkits (user_id, bot_id, connection_id, allow_all_tools, allowed_tools)
      values (${user}, ${bot}, ${active}, false, '{GMAIL_READ}')`);
    await handle.db.execute(sql`
      insert into composio_connect_states (id, user_id, state_hash, toolkit, expires_at)
      values (${flow}, ${user}, null, 'notion', now() + interval '10 minutes')`);
    await applyMigrationsThrough(handle, MIGRATIONS_BEFORE + 3);
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  test("connections keep their ids, revisions and accounts under connector composio", async () => {
    const rows = [...(await handle.db.execute(sql`select id, connector_id, app, external_account_id, status, revision from connections order by id`))];
    expect(rows).toEqual([
      { id: active, connector_id: "composio", app: "gmail", external_account_id: "ca_gmail", status: "active", revision: 3 },
      { id: revoked, connector_id: "composio", app: "github", external_account_id: null, status: "revoked", revision: 2 },
    ]);
  });

  test("grants and open flows move with them", async () => {
    expect([...(await handle.db.execute(sql`select bot_id, connection_id, allow_all_tools, allowed_tools from bot_connection_grants`))]).toEqual([
      { bot_id: bot, connection_id: active, allow_all_tools: false, allowed_tools: ["GMAIL_READ"] },
    ]);
    expect([...(await handle.db.execute(sql`select id, connector_id, app from connection_connect_states`))]).toEqual([{ id: flow, connector_id: "composio", app: "notion" }]);
  });

  test("the old tables are gone", async () => {
    const left = [...(await handle.db.execute(sql`select tablename from pg_tables where schemaname = 'public' and tablename like '%composio%'`))];
    expect(left).toEqual([]);
  });
});

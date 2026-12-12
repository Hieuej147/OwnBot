import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { type ScratchDatabase, applyMigrationsBefore, createScratchDatabase, migrationsFolder } from "./migration-test-db.ts";

describe.skipIf(process.env.VERIFY_DATABASE !== "1")("sandbox migration for legacy MCP servers and Web access", () => {
  let scratch: ScratchDatabase | undefined;

  beforeAll(async () => { scratch = await createScratchDatabase(); });
  afterAll(async () => { await scratch?.drop(); });

  test("retires legacy stdio while preserving remote MCP and enabling Web access for existing and new bots", async () => {
    const handle = scratch!.handle;
    await applyMigrationsBefore(handle, 103);
    const { db } = handle;
    const owner = crypto.randomUUID();
    const bot = crypto.randomUUID();
    const secret = crypto.randomUUID();
    const stdio = crypto.randomUUID();
    await db.execute(sql`insert into users (id, email) values (${owner}, ${owner + "@example.com"})`);
    await db.execute(sql`insert into bots (id, user_id, name) values (${bot}, ${owner}, 'Existing')`);
    await db.execute(sql`insert into secrets (id, user_id, name, ciphertext) values (${secret}, ${owner}, 'token', 'value')`);
    await db.execute(sql`insert into mcp_servers (id, user_id, slug, name, transport, stdio_profile, revision) values (${stdio}, ${owner}, 'echo', 'Echo', 'stdio', 'echo', 7)`);
    await db.execute(sql`insert into mcp_servers (user_id, slug, name, transport, endpoint) values (${owner}, 'docs', 'Docs', 'streamable_http', 'https://docs.example.com/mcp')`);
    await db.execute(sql`insert into mcp_stdio_bindings (user_id, server_id, env_name, secret_id) values (${owner}, ${stdio}, 'TOKEN', ${secret})`);
    await db.execute(sql`insert into bot_mcp_servers (user_id, bot_id, server_id) values (${owner}, ${bot}, ${stdio})`);

    await migrate(db, { migrationsFolder });

    expect(await db.execute(sql`select slug, transport, enabled, revision, stdio_profile, endpoint from mcp_servers where user_id = ${owner} order by slug`)).toEqual([
      { slug: "docs", transport: "streamable_http", enabled: true, revision: 1, stdio_profile: null, endpoint: "https://docs.example.com/mcp" },
      { slug: "echo", transport: "retired_stdio", enabled: false, revision: 8, stdio_profile: "echo", endpoint: null },
    ]);
    expect(await db.execute(sql`select * from mcp_stdio_bindings where user_id = ${owner}`)).toHaveLength(0);
    expect(await db.execute(sql`select * from bot_mcp_servers where user_id = ${owner}`)).toHaveLength(0);
    expect(await db.execute(sql`select web_access from bots where user_id = ${owner} and id = ${bot}`)).toEqual([{ web_access: true }]);
    expect(await db.execute(sql`insert into bots (user_id, name) values (${owner}, 'New') returning web_access`)).toEqual([{ web_access: true }]);
    await expect(db.execute(sql`update mcp_servers set enabled = true where user_id = ${owner} and id = ${stdio}`)).rejects.toMatchObject({ cause: { code: "23514" } });
    await expect(db.execute(sql`insert into mcp_servers (user_id, slug, name, transport, stdio_profile, enabled) values (${owner}, 'another', 'Another', 'stdio', 'echo', false)`)).rejects.toMatchObject({ cause: { code: "23514" } });
  });
});

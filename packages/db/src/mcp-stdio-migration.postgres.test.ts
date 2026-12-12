import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { sql } from "drizzle-orm";
import type { DatabaseHandle } from "./client.ts";
import { type ScratchDatabase, applyMigrationsBefore, applyMigrationsThrough, createScratchDatabase } from "./migration-test-db.ts";

/**
 * Migrations 0066 (endpoint nullable, stdio_profile, mcp_stdio_bindings: additive) and 0067 (the
 * transport shape constraint), applied to a throwaway database holding remote servers written
 * under the 0065 schema. No data step is needed: every existing row is remote with an endpoint.
 */
const enabled = process.env.VERIFY_DATABASE === "1";
/** 0000–0065: the schema before stdio servers. */
const MIGRATIONS_BEFORE_STDIO = 66;

describe.skipIf(!enabled)("stdio MCP servers on existing data", () => {
  let scratch: ScratchDatabase;
  let handle: DatabaseHandle;
  const user = crypto.randomUUID();
  const other = crypto.randomUUID();
  const http = crypto.randomUUID();
  const sse = crypto.randomUUID();
  const secret = crypto.randomUUID();
  const othersSecret = crypto.randomUUID();

  beforeAll(async () => {
    scratch = await createScratchDatabase();
    handle = scratch.handle;
    await applyMigrationsBefore(handle, MIGRATIONS_BEFORE_STDIO);
    const { db } = handle;
    await db.execute(sql`insert into users (id, email) values (${user}, ${`${user}@example.com`}), (${other}, ${`${other}@example.com`})`);
    await db.execute(sql`insert into secrets (id, user_id, name, ciphertext) values (${secret}, ${user}, 'key', 'x'), (${othersSecret}, ${other}, 'key', 'x')`);
    await db.execute(sql`
      insert into mcp_servers (id, user_id, slug, name, transport, endpoint, secret_id, secret_header) values
        (${http}, ${user}, 'docs', 'Docs', 'streamable_http', 'https://docs.example.com/mcp', ${secret}, 'X-Key'),
        (${sse}, ${user}, 'old', 'Old', 'sse', 'https://old.example.com/sse', null, null)
    `);
    await applyMigrationsThrough(handle, 68);
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  test("remote servers keep their endpoint, transport, secret and revision, and get no profile", async () => {
    const rows = await handle.db.execute<Record<string, unknown>>(sql`select slug, transport, endpoint, stdio_profile, secret_id, revision from mcp_servers order by slug`);
    expect(rows.map((row) => ({ ...row }))).toEqual([
      { slug: "docs", transport: "streamable_http", endpoint: "https://docs.example.com/mcp", stdio_profile: null, secret_id: secret, revision: 1 },
      { slug: "old", transport: "sse", endpoint: "https://old.example.com/sse", stdio_profile: null, secret_id: null, revision: 1 },
    ]);
  });

  test("the discriminator: stdio has a profile and no endpoint or header secret; remote has an endpoint and no profile", async () => {
    const { db } = handle;
    const insert = (slug: string, transport: string, endpoint: string | null, profile: string | null, secretId: string | null = null, header: string | null = null) =>
      db.execute(sql`insert into mcp_servers (user_id, slug, name, transport, endpoint, stdio_profile, secret_id, secret_header) values (${user}, ${slug}, 'S', ${transport}, ${endpoint}, ${profile}, ${secretId}, ${header})`);
    await insert("echo", "stdio", null, "ownbot-test-echo");
    for (const [slug, transport, endpoint, profile, secretId, header] of [
      ["s1", "stdio", "https://x.example.com", "p"],
      ["s2", "stdio", null, null],
      ["s3", "stdio", null, "p", secret, "X-Key"],
      ["s4", "streamable_http", null, null],
      ["s5", "sse", "https://x.example.com", "p"],
      ["s6", "websocket", "https://x.example.com", null],
    ] as const) {
      await expect(insert(slug, transport, endpoint, profile, secretId ?? null, header ?? null), slug).rejects.toThrow();
    }
  });

  test("a binding joins the user's own server and secret only, one per name, and holds the secret", async () => {
    const { db } = handle;
    const [{ id: echo }] = (await db.execute<{ id: string }>(sql`select id from mcp_servers where slug = 'echo'`)) as unknown as [{ id: string }];
    await db.execute(sql`insert into mcp_stdio_bindings (user_id, server_id, env_name, secret_id) values (${user}, ${echo}, 'ECHO_TOKEN', ${secret})`);
    for (const statement of [
      sql`insert into mcp_stdio_bindings (user_id, server_id, env_name, secret_id) values (${user}, ${echo}, 'ECHO_TOKEN', ${secret})`,
      sql`insert into mcp_stdio_bindings (user_id, server_id, env_name, secret_id) values (${user}, ${echo}, 'OTHER', ${othersSecret})`,
      sql`insert into mcp_stdio_bindings (user_id, server_id, env_name, secret_id) values (${other}, ${echo}, 'OTHER', ${othersSecret})`,
      sql`insert into mcp_stdio_bindings (user_id, server_id, env_name, secret_id) values (${user}, ${echo}, 'lower', ${secret})`,
      sql`delete from secrets where id = ${secret}`,
    ]) {
      await expect(db.execute(statement)).rejects.toThrow();
    }
    await db.execute(sql`delete from mcp_servers where id = ${echo}`);
    expect(await db.execute(sql`select * from mcp_stdio_bindings`)).toHaveLength(0);
  });
});

import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import type { DatabaseHandle } from "./client.ts";
import {
  type ScratchDatabase,
  applyMigrationsBefore,
  applyMigrationsThrough,
  createScratchDatabase,
  migrationsFolder,
} from "./migration-test-db.ts";
import { createBot, updateBot } from "./repos/bots.ts";

/**
 * Migration 0025 adds bots.runtime_kind (not null, default 'local') and bots.runtime_endpoint_url
 * (nullable) with their CHECKs, in one generated file: the default fills every existing row and
 * those rows have no URL, so both CHECKs hold for them. Applied here to a throwaway database holding
 * bots written under the 0024 schema.
 */

const enabled = process.env.VERIFY_DATABASE === "1";
/** 0000–0024: the schema before the runtime columns. */
const MIGRATIONS_BEFORE_RUNTIME = 25;

describe.skipIf(!enabled)("bots runtime columns on existing data", () => {
  let scratch: ScratchDatabase;
  let handle: DatabaseHandle;
  const userId = crypto.randomUUID();
  const threadId = crypto.randomUUID();
  const runId = crypto.randomUUID();
  const oldBotIds = [crypto.randomUUID(), crypto.randomUUID()];

  beforeAll(async () => {
    scratch = await createScratchDatabase();
    handle = scratch.handle;
    await applyMigrationsBefore(handle, MIGRATIONS_BEFORE_RUNTIME);

    const { db } = handle;
    await db.execute(sql`insert into users (id, email) values (${userId}, ${`${userId}@example.com`})`);
    await db.execute(sql`
      insert into bots (id, user_id, name, is_default, model_id)
      values (${oldBotIds[0]}, ${userId}, 'Assistant', true, null), (${oldBotIds[1]}, ${userId}, 'Coder', false, 'some/model')
    `);

    await applyMigrationsThrough(handle, 99);
    await db.execute(sql`
      insert into threads (id, user_id, bot_id) values (${threadId}, ${userId}, ${oldBotIds[0]})
    `);
    await db.execute(sql`
      insert into runs (id, thread_id, status, execution_intent)
      values (${runId}, ${threadId}, 'queued', '{"bot":{"runtimeKind":"local","modelId":"legacy-model"}}'::jsonb)
    `);
    await migrate(handle.db, { migrationsFolder });
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  test("legacy bots become CLI bots without a provider and keep their model fields", async () => {
    const rows = await handle.db.execute<{ id: string; model_id: string | null; runtime_kind: string; runtime_endpoint_url: string | null; provider: string | null }>(sql`
      select id, model_id, runtime_kind, runtime_endpoint_url, provider from bots where user_id = ${userId} order by name
    `);
    expect(rows.map((row) => ({ ...row }))).toEqual([
      { id: oldBotIds[0], model_id: null, runtime_kind: "cli", runtime_endpoint_url: null, provider: null },
      { id: oldBotIds[1], model_id: "some/model", runtime_kind: "cli", runtime_endpoint_url: null, provider: null },
    ]);
  });

  test("queued legacy runs read the converted runtime after cutover", async () => {
    const [run] = await handle.db.execute<{ execution_intent: unknown }>(sql`
      select execution_intent from runs where thread_id = ${threadId} and id = ${runId}
    `);
    expect(run?.execution_intent).toEqual({ bot: { runtimeKind: "cli", provider: null, modelId: "legacy-model" } });
  });

  test("a new bot defaults to CLI and can switch between remote and CLI", async () => {
    const created = await createBot(handle.db, { userId, name: "Fresh" });
    expect(created).toMatchObject({ runtimeKind: "cli", runtimeEndpointUrl: null });

    const remote = await updateBot(handle.db, {
      botId: created.id,
      userId,
      fields: { runtimeKind: "agui_remote", runtimeEndpointUrl: "https://agent.example.com/run" },
    });
    expect(remote).toMatchObject({ runtimeKind: "agui_remote", runtimeEndpointUrl: "https://agent.example.com/run" });

    const cli = await updateBot(handle.db, {
      botId: created.id,
      userId,
      fields: { runtimeKind: "cli", runtimeEndpointUrl: null, provider: "openrouter" },
    });
    expect(cli).toMatchObject({ runtimeKind: "cli", runtimeEndpointUrl: null });
  });

  test.each([
    ["an unknown kind", "cloud", null, null, "bots_runtime_kind_check"],
    ["a CLI bot with an endpoint", "cli", "https://agent.example.com/", null, "bots_runtime_endpoint_check"],
    ["a remote bot without an endpoint", "agui_remote", null, null, "bots_runtime_endpoint_check"],
    ["a CLI bot with an unknown provider", "cli", null, "unknown", "bots_provider_id_check"],
    ["a remote bot with a provider", "agui_remote", "https://agent.example.com/", "codex", "bots_provider_runtime_check"],
    ["a legacy local bot", "local", null, null, "bots_runtime_kind_check"],
  ])("the database refuses %s", async (_name, kind, url, provider, constraint) => {
    const insert = handle.db.execute(sql`
      insert into bots (user_id, name, runtime_kind, runtime_endpoint_url, provider)
      values (${userId}, 'Bad', ${kind}, ${url}, ${provider})
    `);
    await expect(insert).rejects.toMatchObject({ cause: { constraint_name: constraint } });
  });
});

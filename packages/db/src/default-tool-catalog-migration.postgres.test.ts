import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { expect, test } from "vitest";
import { applyMigrationsBefore, applyMigrationsThrough, createScratchDatabase, migrationsFolder } from "./migration-test-db.ts";

test.skipIf(process.env.VERIFY_DATABASE !== "1")("catalog migration adds discovery once and preserves existing policy rules", async () => {
  const scratch = await createScratchDatabase();
  const { db } = scratch.handle;
  try {
    await applyMigrationsBefore(scratch.handle, 75);
    const plain = crypto.randomUUID();
    const holder = crypto.randomUUID();
    for (const id of [plain, holder]) await db.execute(sql`insert into users (id, email) values (${id}, ${`${id}@example.com`})`);
    await db.execute(sql`insert into policy_rules (user_id, effect, match, label) values (${holder}, 'deny', '{}', 'default: browse tools')`);
    const read = async () => [...await db.execute(sql`select id, user_id, effect, match, label from policy_rules order by user_id, id`)];
    const before = await read();
    await applyMigrationsThrough(scratch.handle, 76);
    const after = await read();
    expect(after).toHaveLength(before.length + 1);
    for (const row of before) expect(after).toContainEqual(row);
    expect(after).toContainEqual(expect.objectContaining({ user_id: plain, effect: "allow", match: { tools: ["tool_search", "tool_describe"] } }));
    await db.execute(sql.raw(readFileSync(join(migrationsFolder, "0075_default_tool_catalog_rule.sql"), "utf8")));
    expect(await read()).toEqual(after);
  } finally {
    await scratch.drop();
  }
});

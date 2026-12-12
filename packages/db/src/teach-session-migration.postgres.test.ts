import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { describe, expect, onTestFinished, test } from "vitest";
import { applyMigrationsBefore, createScratchDatabase, migrationsFolder } from "./migration-test-db.ts";
import { createTeachSessionRepo } from "./repos/teach-sessions.ts";
import { teachSessions } from "./schema.ts";

describe.skipIf(process.env.VERIFY_DATABASE !== "1")("Teach sessions migration 0160", () => {
  test("preserves existing skill learning drafts and enforces teaching scope and recording limits", async () => {
    const scratch = await createScratchDatabase();
    onTestFinished(() => scratch.drop());
    await applyMigrationsBefore(scratch.handle, 160);
    const { db } = scratch.handle;
    const userId = crypto.randomUUID();
    const other = crypto.randomUUID();
    const botId = crypto.randomUUID();
    const threadId = crypto.randomUUID();
    const draft = { name: "monthly-report", description: "Build a report", whenToUse: "Each month", steps: ["Check the dates"],
      checks: [], askFirst: [], source: { threadId, turnIds: [crypto.randomUUID()] } };
    await db.execute(sql`insert into users (id, email) values (${userId}, 'owner@teach.test'), (${other}, 'other@teach.test')`);
    await db.execute(sql`insert into bots (id, user_id, name) values (${botId}, ${userId}, 'Report bot')`);
    await db.execute(sql`insert into threads (id, user_id, bot_id) values (${threadId}, ${userId}, ${botId})`);
    await db.execute(sql`insert into skill_questions (user_id, thread_id, bot_id, dedupe_key, kind, draft)
      values (${userId}, ${threadId}, ${botId}, 'create:monthly-report', 'create', ${JSON.stringify(draft)}::jsonb)`);
    await migrate(db, { migrationsFolder });
    expect(await db.execute(sql`select draft from skill_questions where user_id = ${userId} and bot_id = ${botId}`)).toEqual([{ draft }]);

    const scope = { userId, botId };
    const input = { ...scope, goal: "Demonstrate export", expiresAt: sql`clock_timestamp() + interval '1 minute'` };
    const [recording] = await db.insert(teachSessions).values(input).returning();
    const repo = createTeachSessionRepo(db);
    expect(await repo.get(scope, recording!.id)).toMatchObject({ status: "recording", draft: null, recording: null });
    expect(await repo.get({ ...scope, userId: other }, recording!.id)).toBeUndefined();
    await expect(db.insert(teachSessions).values({ ...input, userId: other })).rejects.toThrow();
    await expect(db.insert(teachSessions).values({ ...input, status: "draft" })).rejects.toThrow();
    await expect(db.insert(teachSessions).values({ ...input, recording: {
      steps: [{ kind: "click", role: "button", label: "😀".repeat(2048) }], truncated: false,
    } })).rejects.toThrow();
  });
});

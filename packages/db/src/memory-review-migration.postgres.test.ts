import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { describe, expect, onTestFinished, test } from "vitest";
import { applyMigrationsBefore, createScratchDatabase, migrationsFolder } from "./migration-test-db.ts";
import { getBotForUser } from "./repos/bots.ts";
import { clearThreadContext } from "./repos/history.ts";
import { loadMemoryReview } from "./repos/memory-review.ts";
import { backgroundJobKey, MESSAGE_LINKED_EVENT } from "@ownbot/contracts";

describe.skipIf(process.env.VERIFY_DATABASE !== "1")("memory review migration 0138", () => {
  test("existing bots default to 20 and a clear can still review an existing conversation", async () => {
    const scratch = await createScratchDatabase();
    onTestFinished(() => scratch.drop());
    await applyMigrationsBefore(scratch.handle, 138);
    const { db } = scratch.handle;
    const userId = crypto.randomUUID();
    const botId = crypto.randomUUID();
    const threadId = crypto.randomUUID();
    const runId = crypto.randomUUID();
    const messageId = crypto.randomUUID();
    await db.execute(sql`insert into users (id, email) values (${userId}, ${`${userId}@example.test`})`);
    await db.execute(sql`insert into bots (id, user_id, name) values (${botId}, ${userId}, 'Existing bot')`);
    await db.execute(sql`insert into threads (id, user_id, bot_id) values (${threadId}, ${userId}, ${botId})`);
    await db.execute(sql`insert into runs (id, thread_id, status, finished_at) values (${runId}, ${threadId}, 'completed', now())`);
    await db.execute(sql`insert into messages (id, thread_id, role, content) values (${messageId}, ${threadId}, 'user', '"Existing conversation"')`);
    await db.execute(sql`insert into events (thread_id, run_id, type, seq, payload) values
      (${threadId}, ${runId}, ${MESSAGE_LINKED_EVENT}, 1, ${JSON.stringify({ type: MESSAGE_LINKED_EVENT, messageId, parentId: null })}::jsonb),
      (${threadId}, ${runId}, 'RUN_FINISHED', 2, null)`);

    await migrate(db, { migrationsFolder });
    const scope = { userId, botId, threadId };
    expect(await getBotForUser(db, scope)).toMatchObject({ memoryReviewInterval: 20 });
    expect(await clearThreadContext(db, scope)).toMatchObject({ status: "cleared" });
    const key = backgroundJobKey({ name: "memory.review", payload: scope });
    expect(await loadMemoryReview(db, scope, { userId, key, revision: 1 })).toMatchObject({
      messages: [{ role: "user", text: "Existing conversation", runId }],
      skillLearning: { mode: "automatic", skills: [], questions: [], steps: [] },
    });
  });
});

import { eq, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { expect, onTestFinished, test } from "vitest";
import { applyMigrationsBefore, createScratchDatabase, migrationsFolder } from "./migration-test-db.ts";
import { tasks, taskUpdates, threads } from "./schema.ts";

test.skipIf(process.env.VERIFY_DATABASE !== "1")("upgrades review and cancelled tasks while retaining their history", async () => {
  const scratch = await createScratchDatabase();
  onTestFinished(() => scratch.drop());
  await applyMigrationsBefore(scratch.handle, 186);
  const { db } = scratch.handle;
  const user = crypto.randomUUID();
  const bot = crypto.randomUUID();
  await db.execute(sql`insert into users (id, email) values (${user}, ${user + "@example.com"})`);
  await db.execute(sql`insert into bots (id, user_id, name, is_default) values (${bot}, ${user}, 'Writer', true)`);

  const rows = [];
  for (const state of ["review", "cancelled", "open", "done"] as const) {
    const id = crypto.randomUUID();
    const thread = crypto.randomUUID();
    rows.push({ id, thread, state });
    await db.execute(sql`insert into threads (id, user_id, bot_id, title, title_source)
      values (${thread}, ${user}, ${bot}, 'Older thread title', 'user')`);
    await db.execute(sql`insert into tasks (id, user_id, bot_id, bot_owner_id, execution_thread_id, title, brief, state, source, summary)
      values (${id}, ${user}, ${bot}, ${user}, ${thread}, 'Draft task', 'Draft a note.', ${state}, 'person', 'Drafted')`);
    if (state === "review") await db.execute(sql`insert into task_updates (task_id, user_id, execution_thread_id, kind, text)
      values (${id}, ${user}, ${thread}, 'proposed_done', 'Original result')`);
  }
  await migrate(db, { migrationsFolder });

  for (const { id, thread, state } of rows) {
    const [task] = await db.select().from(tasks).where(eq(tasks.id, id));
    expect(task).toMatchObject({
      state: state === "review" ? "open" : state === "cancelled" ? "done" : state,
      executionThreadId: thread, title: "Draft task", brief: "Draft a note.", summary: "Drafted",
    });
    const [executionThread] = await db.select().from(threads).where(eq(threads.id, thread));
    expect(executionThread).toMatchObject({ title: "Draft task", titleSource: "user" });
  }
  expect(await db.select().from(taskUpdates).where(eq(taskUpdates.userId, user)))
    .toMatchObject([{ taskId: rows[0]!.id, kind: "note", text: "Original result" }]);
  await expect(db.execute(sql`update tasks set state = 'review' where id = ${rows[0]!.id}`)).rejects.toThrow();
});

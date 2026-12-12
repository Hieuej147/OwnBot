import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { sql } from "drizzle-orm";
import type { DatabaseHandle } from "./client.ts";
import {
  type ScratchDatabase,
  applyMigrationsBefore,
  applyMigrationsThrough,
  createScratchDatabase,
  migrationsFolder,
} from "./migration-test-db.ts";

/**
 * Migration 0010 backfills messages.parent_id and threads.head_message_id for threads written
 * before the server maintained the tree. It is applied to a throwaway database holding threads
 * written under the 0009 schema. The pre-check queries below are the read-only SQL to run on a
 * real database right before migrating: their counts must equal the rows the migration changes.
 */

const enabled = process.env.VERIFY_DATABASE === "1";
/** 0000–0009: the schema before the backfill. */
const MIGRATIONS_BEFORE_BACKFILL = 10;

const UNTOUCHED_THREADS = `
  untouched as (
    select t.id from threads t
    where not exists (select 1 from messages m where m.thread_id = t.id and m.parent_id is not null))`;

/** Pre-check 1: messages that get a parent, plus sanity counts that must be 0. */
const PRECHECK_MESSAGES = `
with ${UNTOUCHED_THREADS},
ordered as (
  select m.thread_id, m.id, m.role, m.created_at,
         lag(m.id) over w as prev_id,
         lag(m.role) over w as prev_role,
         lag(m.created_at) over w as prev_created_at,
         row_number() over w as rn
  from messages m join untouched u on u.id = m.thread_id
  window w as (partition by m.thread_id order by m.created_at, m.id))
select count(*) filter (where prev_id is not null)::int as parent_rows_to_set,
       count(*) filter (where role = 'assistant' and prev_role = 'assistant')::int as consecutive_assistants,
       count(*) filter (where rn = 1 and role <> 'user')::int as threads_not_starting_with_user,
       count(*) filter (where created_at = prev_created_at)::int as created_at_ties
from ordered`;

/** Pre-check 2: threads whose head is set or changed. */
const PRECHECK_HEADS = `
with ${UNTOUCHED_THREADS},
last_message as (
  select distinct on (m.thread_id) m.thread_id, m.id
  from messages m join untouched u on u.id = m.thread_id
  order by m.thread_id, m.created_at desc, m.id desc)
select count(*) filter (where t.head_message_id is null)::int as head_null_to_set,
       count(*) filter (where t.head_message_id <> l.id)::int as head_to_change,
       count(*) filter (where t.head_message_id = l.id)::int as head_unchanged,
       (select count(*) from threads t2 where not exists (select 1 from untouched u where u.id = t2.id))::int
         as threads_with_tree_skipped
from threads t join last_message l on l.thread_id = t.id`;

type MessageRow = { thread: string; id: string; parent_id: string | null; version: string };
type ThreadRow = { thread: string; head: string | null; version: string };

/** Every row with its xmin: an UPDATE writes a new row version even when the value is the same. */
async function snapshot(handle: DatabaseHandle) {
  const messages = await handle.db.execute<MessageRow>(sql`
    select t.title as thread, m.id, m.parent_id, m.xmin::text as version
    from messages m join threads t on t.id = m.thread_id order by t.title, m.id
  `);
  const threads = await handle.db.execute<ThreadRow>(sql`
    select title as thread, head_message_id as head, xmin::text as version from threads order by title
  `);
  const reactions = await handle.db.execute(sql`
    select thread_id, message_id, user_id, emoji, created_at::text from message_reactions
    order by message_id, emoji
  `);
  return { messages: [...messages], threads: [...threads], reactions: [...reactions] };
}

function changed<T extends { version: string }>(before: T[], after: T[], key: (row: T) => string) {
  const versions = new Map(before.map((row) => [key(row), row.version]));
  return after.filter((row) => versions.get(key(row)) !== row.version);
}

const messageKey = (row: MessageRow) => `${row.thread}/${row.id}`;
const threadKey = (row: ThreadRow) => row.thread;

describe.skipIf(!enabled)("backfill_message_tree on existing data", () => {
  let scratch: ScratchDatabase;
  let handle: DatabaseHandle;
  let before: Awaited<ReturnType<typeof snapshot>>;
  let after: Awaited<ReturnType<typeof snapshot>>;
  let precheck: { messages: Record<string, number>; heads: Record<string, number> };
  const userId = crypto.randomUUID();
  const botId = crypto.randomUUID();

  beforeAll(async () => {
    scratch = await createScratchDatabase();
    handle = scratch.handle;
    await applyMigrationsBefore(handle, MIGRATIONS_BEFORE_BACKFILL);
    const { db } = handle;

    await db.execute(sql`insert into users (id, email) values (${userId}, ${`${userId}@example.com`})`);
    await db.execute(
      sql`insert into bots (id, user_id, name, is_default) values (${botId}, ${userId}, 'Assistant', true)`,
    );
    const thread = async (title: string) => {
      const id = crypto.randomUUID();
      await db.execute(
        sql`insert into threads (id, user_id, bot_id, title) values (${id}, ${userId}, ${botId}, ${title})`,
      );
      return id;
    };
    /** [id, role, second] → created_at 2026-10-01 10:00:<second>; ids deliberately not in time order. */
    const insertMessages = async (
      threadId: string,
      rows: [string, string, number, string | null][],
    ) => {
      for (const [id, role, second, parentId] of rows) {
        await db.execute(sql`
          insert into messages (id, thread_id, parent_id, role, content, created_at)
          values (${id}, ${threadId}, ${parentId}, ${role}, ${JSON.stringify({ text: `${id} — tiếng Việt` })}::jsonb,
                  ${`2026-10-01T10:00:${String(second).padStart(2, "0")}Z`}::timestamptz)
        `);
      }
    };
    const setHead = (threadId: string, head: string) =>
      db.execute(sql`update threads set head_message_id = ${head} where id = ${threadId}`);
    const react = (threadId: string, messageId: string, emoji: string) =>
      db.execute(sql`
        insert into message_reactions (thread_id, message_id, user_id, emoji)
        values (${threadId}, ${messageId}, ${userId}, ${emoji})
      `);

    // t1-linear: four messages, head null (the common legacy shape); reactions on two of them.
    const t1 = await thread("t1-linear");
    await insertMessages(t1, [
      ["z-u1", "user", 1, null],
      ["y-a1", "assistant", 2, null],
      ["x-u2", "user", 3, null],
      ["w-a2", "assistant", 4, null],
    ]);
    await react(t1, "y-a1", "👍");
    await react(t1, "w-a2", "❤️");
    // t2-stale-head: head on the user message (last run failed) → moves to the last message.
    const t2 = await thread("t2-stale-head");
    await insertMessages(t2, [
      ["u1", "user", 1, null],
      ["a1", "assistant", 2, null],
      ["u2", "user", 3, null],
    ]);
    await setHead(t2, "a1");
    // t3-tree: already has a tree with a branch; must not be touched.
    const t3 = await thread("t3-tree");
    await insertMessages(t3, [
      ["r", "user", 1, null],
      ["b1", "assistant", 2, "r"],
      ["b2", "assistant", 3, "r"],
      ["c", "user", 4, null],
    ]);
    await setHead(t3, "b1");
    await react(t3, "b2", "😂");
    // t4-single: one message, head null → head only.
    const t4 = await thread("t4-single");
    await insertMessages(t4, [["only", "user", 1, null]]);
    // t5-empty: no messages → untouched.
    await thread("t5-empty");
    // t6-head-ok: head already on the last message → parents only, thread row untouched.
    const t6 = await thread("t6-head-ok");
    await insertMessages(t6, [
      ["u1", "user", 1, null],
      ["a1", "assistant", 2, null],
    ]);
    await setHead(t6, "a1");

    const [messagesCheck] = await db.execute<Record<string, number>>(sql.raw(PRECHECK_MESSAGES));
    const [headsCheck] = await db.execute<Record<string, number>>(sql.raw(PRECHECK_HEADS));
    precheck = { messages: messagesCheck!, heads: headsCheck! };

    before = await snapshot(handle);
    // Through 0010 only: a later migration (0022) rewrites titled threads on purpose.
    await applyMigrationsThrough(handle, MIGRATIONS_BEFORE_BACKFILL + 1);
    after = await snapshot(handle);
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  test("the pre-check predicts the shape of the test data", () => {
    expect(precheck).toEqual({
      messages: {
        parent_rows_to_set: 3 + 2 + 0 + 1,
        consecutive_assistants: 0,
        threads_not_starting_with_user: 0,
        created_at_ties: 0,
      },
      heads: {
        head_null_to_set: 2, // t1, t4
        head_to_change: 1, // t2
        head_unchanged: 1, // t6
        threads_with_tree_skipped: 1, // t3
      },
    });
  });

  test("linear threads are chained in created_at order and the head is the last message", () => {
    const tree = (thread: string) =>
      after.messages.filter((row) => row.thread === thread).map((row) => [row.id, row.parent_id]);
    const head = (thread: string) => after.threads.find((row) => row.thread === thread)?.head;

    expect(tree("t1-linear")).toEqual([
      ["w-a2", "x-u2"],
      ["x-u2", "y-a1"],
      ["y-a1", "z-u1"],
      ["z-u1", null],
    ]);
    expect(head("t1-linear")).toBe("w-a2");
    expect(tree("t2-stale-head")).toEqual([
      ["a1", "u1"],
      ["u1", null],
      ["u2", "a1"],
    ]);
    expect(head("t2-stale-head")).toBe("u2");
    expect(tree("t4-single")).toEqual([["only", null]]);
    expect(head("t4-single")).toBe("only");
    expect(tree("t6-head-ok")).toEqual([
      ["a1", "u1"],
      ["u1", null],
    ]);
    expect(head("t6-head-ok")).toBe("a1");
    expect(head("t5-empty")).toBeNull();
  });

  test("a thread that already has a tree is untouched, row versions included", () => {
    const of = <T extends { thread: string }>(rows: T[]) => rows.filter((row) => row.thread === "t3-tree");
    expect(of(after.messages)).toEqual(of(before.messages));
    expect(of(after.threads)).toEqual(of(before.threads));
  });

  test("updated row counts equal the pre-check counts; nothing else is rewritten", () => {
    const changedMessages = changed(before.messages, after.messages, messageKey);
    const changedThreads = changed(before.threads, after.threads, threadKey);

    expect(changedMessages).toHaveLength(precheck.messages.parent_rows_to_set!);
    for (const row of changedMessages) {
      expect(before.messages.find((old) => messageKey(old) === messageKey(row))?.parent_id).toBeNull();
      expect(row.parent_id).not.toBeNull();
    }
    expect(changedThreads.map(threadKey).sort()).toEqual(["t1-linear", "t2-stale-head", "t4-single"]);
    expect(changedThreads).toHaveLength(
      precheck.heads.head_null_to_set! + precheck.heads.head_to_change!,
    );
    expect(after.messages).toHaveLength(before.messages.length);
    expect(after.threads).toHaveLength(before.threads.length);
  });

  test("reactions survive", () => {
    expect(before.reactions).toHaveLength(3);
    expect(after.reactions).toEqual(before.reactions);
  });

  test("a second run changes nothing", async () => {
    const statements = readFileSync(
      join(migrationsFolder, "0010_backfill_message_tree.sql"),
      "utf8",
    ).split("--> statement-breakpoint");
    for (const statement of statements) {
      await handle.db.execute(sql.raw(statement));
    }
    expect(await snapshot(handle)).toEqual(after);
  });
});

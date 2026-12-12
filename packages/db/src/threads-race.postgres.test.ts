import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { type DatabaseHandle, createDb } from "./client.ts";
import { createThreadIfAbsent } from "./repos/threads.ts";
import { deleteUsersByIds } from "./repos/users.ts";
import { users } from "./schema.ts";
import { seedBot } from "./test-seed.ts";

/**
 * Two first runs on one new thread id insert it at the same moment (thread-busy.postgres.test.ts).
 * threads has two unique indexes, the primary key (id) and threads_id_user_bot_unique
 * (id, user_id, bot_id, migration 0038). ON CONFLICT (id) DO NOTHING only absorbs a conflict on its
 * arbiter, the primary key: when both inserts pass the arbiter pre-check before either row exists,
 * the loser can meet the winner's row on the other unique index first and fail with 23505 instead
 * of doing nothing. Exactly one insert must create the thread; the other answers undefined.
 */

const enabled = process.env.VERIFY_DATABASE === "1";
/** Pairs raced per run: the window is small, so many pairs make a loss near certain before the fix. */
const PAIRS = 200;

describe.skipIf(!enabled)("createThreadIfAbsent under concurrency", () => {
  let handle: DatabaseHandle;
  const userId = crypto.randomUUID();
  let botId: string;

  beforeAll(async () => {
    handle = createDb();
    await handle.db.insert(users).values({ id: userId, email: `threads-race-${userId}@example.com` });
    botId = (await seedBot(handle.db, { userId })).id;
  });

  afterAll(async () => {
    await deleteUsersByIds(handle.db, [userId]);
    await handle.close();
  });

  test("two inserts of one new id at once: one thread, never a unique violation", async () => {
    const outcomes = await Promise.all(
      Array.from({ length: PAIRS }, async () => {
        const id = crypto.randomUUID();
        const results = await Promise.allSettled([createThreadIfAbsent(handle.db, { id, userId, botId }), createThreadIfAbsent(handle.db, { id, userId, botId })]);
        const failure = (reason: unknown) => `error:${(reason as { cause?: { constraint_name?: string } }).cause?.constraint_name ?? "?"}`;
        return results.map((result) => (result.status === "rejected" ? failure(result.reason) : result.value ? "created" : "absent")).sort().join("+");
      }),
    );
    const counts = outcomes.reduce<Record<string, number>>((all, outcome) => ({ ...all, [outcome]: (all[outcome] ?? 0) + 1 }), {});
    expect(counts).toEqual({ "absent+created": PAIRS });
  });
});

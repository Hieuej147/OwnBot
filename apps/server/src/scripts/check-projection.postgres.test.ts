import { createEchoRuntime } from "../../../../packages/testkit/src/echo-runtime.ts";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  type DatabaseHandle,
  createDb,
  createThread,
  deleteUsersByIds,
  inReadOnlyTransaction,
  insertInterrupt,
  loadMessages,
  schema,
} from "@ownbot/db";
import { executeRun } from "@ownbot/runner/executor/run-executor.ts";
import { framesOf } from "@ownbot/runner/executor/internal-runtime.ts";
import { DatabaseNameMismatchError, checkProjection, formatReport } from "./check-projection.ts";
import { seedBot, seedDevUser } from "@ownbot/db/test-seed";

const enabled = process.env.VERIFY_DATABASE === "1";

/** Postgres SQLSTATE of an error thrown by drizzle (the driver error is the cause). */
function sqlState(error: unknown): string | undefined {
  const cause = (error as { cause?: { code?: string } })?.cause;
  return cause?.code ?? (error as { code?: string })?.code;
}

describe("check-projection database guard", () => {
  test("refuses a --database other than the one DATABASE_URL names, before connecting", async () => {
    // Port 1 has no server: a connection attempt would fail with another error.
    const url = "postgres://postgres:postgres@127.0.0.1:1/ownbot";
    await expect(checkProjection({ url, database: "ownbot_test" })).rejects.toBeInstanceOf(
      DatabaseNameMismatchError,
    );
    await expect(
      checkProjection({ url: `${url}?database=other`, database: "ownbot" }),
    ).rejects.toBeInstanceOf(DatabaseNameMismatchError);
  });
});

describe.skipIf(!enabled)("check-projection on the test database", () => {
  let handle: DatabaseHandle;
  const userId = crypto.randomUUID();
  const url = process.env.DATABASE_URL!;

  beforeAll(async () => {
    handle = createDb(url);
    await seedDevUser(handle.db, { id: userId, email: `check-${userId}@example.com` });
  });

  afterAll(async () => {
    if (!handle) return;
    await deleteUsersByIds(handle.db, [userId]);
    await handle.close();
  });

  test("the transaction it reads in refuses writes", async () => {
    const probe = crypto.randomUUID();
    const error = await inReadOnlyTransaction(handle.db, (tx) =>
      tx.insert(schema.users).values({ id: probe, email: `probe-${probe}@example.com` }),
    ).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(sqlState(error)).toBe("25006");
  });

  test("a thread written by the executor matches; a tampered message is reported by id, without its text", async () => {
    const bot = await seedBot(handle.db, { userId });
    const thread = await createThread(handle.db, { userId, botId: bot.id });
    for await (const _ of executeRun(
      { db: handle.db, runtime: framesOf(createEchoRuntime()) },
      { actorId: userId, bot, thread, runId: crypto.randomUUID(), userMessages: [{ id: "u1", text: "hi" }] },
    )) {
      // drain
    }

    const clean = await checkProjection({ url, database: "ownbot_test" });
    expect(clean.database).toBe("ownbot_test");
    expect(clean.mismatches.map((mismatch) => mismatch.threadId)).not.toContain(thread.id);

    const assistant = (await loadMessages(handle.db, { threadId: thread.id, userId })).find(
      (row) => row.role === "assistant",
    )!;
    // A content change with no event: the log no longer rebuilds this row. No repo function
    // writes content without logging, so the test goes through the driver drizzle wraps
    // (drizzle-orm postgres-js/driver.d.ts:23 `$client`; @ownbot/server has no drizzle-orm).
    const client = (handle.db as unknown as { $client: (query: TemplateStringsArray, ...values: unknown[]) => Promise<unknown> }).$client;
    await client`update messages set content = ${JSON.stringify({ text: "tampered secret" })}::jsonb where thread_id = ${thread.id} and id = ${assistant.id}`;

    const report = await checkProjection({ url, database: "ownbot_test" });
    expect(report.mismatches).toContainEqual({ threadId: thread.id, problems: [`${assistant.id}: text`] });
    const printed = formatReport(report);
    expect(printed).toContain(`MISMATCH thread ${thread.id}: ${assistant.id}: text`);
    expect(printed).not.toContain("tampered secret");
  });

  test("an interrupt its run never sent is reported by id, with the counts", async () => {
    const bot = await seedBot(handle.db, { userId });
    const thread = await createThread(handle.db, { userId, botId: bot.id });
    const runId = crypto.randomUUID();
    for await (const _ of executeRun(
      { db: handle.db, runtime: framesOf(createEchoRuntime()) },
      { actorId: userId, bot, thread, runId, userMessages: [{ id: "u1", text: "hi" }] },
    )) {
      // drain
    }
    const assistant = (await loadMessages(handle.db, { threadId: thread.id, userId })).find((row) => row.role === "assistant")!;
    const interrupt = await insertInterrupt(handle.db, {
      userId,
      botId: bot.id,
      threadId: thread.id,
      runId,
      kind: "approval_required",
      reason: "tool_call",
      toolCallId: "call-x",
      anchorMessageId: assistant.id,
      effectId: null,
      expiresAt: new Date(Date.now() + 60_000),
    });

    const report = await checkProjection({ url, database: "ownbot_test" });
    expect(report.mismatches).toContainEqual({ threadId: thread.id, problems: [`interrupt ${interrupt.id}: not sent`] });
    expect(report.comparedInterrupts).toBeGreaterThanOrEqual(1);
    expect(formatReport(report)).toMatch(/\d+ messages and \d+ interrupts compared/);
  });
});

import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import {
  type DatabaseHandle,
  archiveThread,
  createBot,
  createDb,
  createRun,
  createThread,
  deleteUsersByIds,
  externalEffects,
  getThreadForUser,
  insertPolicyRule,
  listAuditEvents,
  users,
} from "@ownbot/db";
import { createActionGateway, createDbAuditStore, createDbPolicySource } from "../gateway/gateway.ts";
import { argumentsFingerprint } from "./fingerprint.ts";
import { ApprovalPending, type RunActionScope, governedTools } from "./governed.ts";

/**
 * The registry's tools through the database gateway: rename_thread renames only the run's own
 * thread, whatever the model sends, and every call leaves its audit rows.
 */

const enabled = process.env.VERIFY_DATABASE === "1";
const runTag = `${process.pid}-${Date.now()}`;

describe.skipIf(!enabled)("governed tools on Postgres", () => {
  let handle: DatabaseHandle;
  const userIds: string[] = [];

  beforeAll(() => {
    handle = createDb();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    if (!handle) return;
    await deleteUsersByIds(handle.db, userIds);
    await handle.close();
  });

  /** A user with a bot and two threads, and the given rules for all their bots. */
  async function actor(rules: Array<{ effect: "allow" | "ask" | "deny"; tools: string[] }>) {
    const { db } = handle;
    const userId = crypto.randomUUID();
    userIds.push(userId);
    await db.insert(users).values({ id: userId, email: `governed-${userIds.length}-${runTag}@example.com` });
    const bot = await createBot(db, { userId, name: "Tools" });
    const thread = await createThread(db, { userId, botId: bot.id, title: "Cũ" });
    const other = await createThread(db, { userId, botId: bot.id, title: "Khác" });
    for (const entry of rules) await insertPolicyRule(db, { userId, effect: entry.effect, match: { tools: entry.tools } });
    // A real run: a write call records its effect under (thread, run, tool call).
    const run = await createRun(db, { threadId: thread.id, status: "running" });
    const scope: RunActionScope = {
      userId,
      botId: bot.id,
      threadId: thread.id,
      runId: run.id,
      initiator: "person",
    };
    const gateway = createActionGateway({ audit: createDbAuditStore(db), policies: createDbPolicySource(db) });
    // The arguments "the run stored": here, the input each call is made with.
    const stored = new Map<string, string>();
    const set = governedTools({ gateway, scope, db, storedArguments: async (toolCallId) => stored.get(toolCallId)! });
    const tool = (name: string) => ({
      execute: (input: unknown, call: { toolCallId: string }) => {
        stored.set(call.toolCallId, JSON.stringify(input));
        return set.tools.find((entry) => entry.name === name)!.execute(input, call);
      },
    });
    return { userId, thread, other, scope, tool };
  }

  const titleOf = async (userId: string, threadId: string) =>
    (await getThreadForUser(handle.db, { userId, threadId }))?.title;

  test("allowed rename_thread renames the run's own thread only; the audit row targets it", async () => {
    const { userId, thread, other, scope, tool } = await actor([{ effect: "allow", tools: ["rename_thread"] }]);

    expect(await tool("rename_thread").execute({ title: "  Kế hoạch 🚀  " }, { toolCallId: "call-r" })).toEqual({
      title: "Kế hoạch 🚀",
    });

    expect(await titleOf(userId, thread.id)).toBe("Kế hoạch 🚀");
    expect(await titleOf(userId, other.id)).toBe("Khác");
    const rows = await listAuditEvents(handle.db, { userId, run: { threadId: scope.threadId, runId: scope.runId } });
    expect(rows).toEqual([
      expect.objectContaining({
        eventType: "action.decided",
        action: "rename_thread",
        decision: "allow",
        carriedOut: true,
        toolCallId: "call-r",
        target: { threadId: thread.id },
      }),
    ]);
    // A write call: recorded in the effect ledger before it ran, completed after; never run twice.
    const effects = (await handle.db.select().from(externalEffects)).filter((row) => row.threadId === thread.id);
    expect(effects).toEqual([
      expect.objectContaining({
        runId: scope.runId,
        toolCallId: "call-r",
        tool: "rename_thread",
        status: "completed",
        decidedAuditId: rows[0]!.id,
        argsFingerprint: argumentsFingerprint(JSON.stringify({ title: "  Kế hoạch 🚀  " })),
      }),
    ]);
    await expect(tool("rename_thread").execute({ title: "Lần hai" }, { toolCallId: "call-r" })).rejects.toMatchObject({
      code: "invalid_arguments",
    });
    expect(await titleOf(userId, thread.id)).toBe("Kế hoạch 🚀");
  });

  test("the default ask rule: nothing is renamed, the sentinel names the ask row", async () => {
    const { userId, thread, scope, tool } = await actor([{ effect: "ask", tools: ["rename_thread"] }]);

    const outcome = await tool("rename_thread").execute({ title: "Mới" }, { toolCallId: "call-a" });

    const [row] = await listAuditEvents(handle.db, { userId, run: { threadId: scope.threadId, runId: scope.runId } });
    expect(outcome).toEqual(
      new ApprovalPending("call-a", "rename_thread", "write", row!.id, argumentsFingerprint('{"title":"Mới"}')!),
    );
    expect(row).toMatchObject({ decision: "ask", carriedOut: false, toolCallId: "call-a" });
    expect(await titleOf(userId, thread.id)).toBe("Cũ");
  });

  test("an archived thread is not renamed: the call fails and is audited as failed", async () => {
    const { userId, thread, scope, tool } = await actor([{ effect: "allow", tools: ["rename_thread"] }]);
    await archiveThread(handle.db, { userId, threadId: thread.id });
    vi.spyOn(console, "log").mockImplementation(() => {});

    await expect(tool("rename_thread").execute({ title: "Mới" }, { toolCallId: "call-x" })).rejects.toMatchObject({
      code: "failed",
      message: "tool rename_thread failed",
    });

    const rows = await listAuditEvents(handle.db, { userId, run: { threadId: scope.threadId, runId: scope.runId } });
    expect(rows.map((row) => row.eventType).sort()).toEqual(["action.decided", "action.failed"]);
  });
});

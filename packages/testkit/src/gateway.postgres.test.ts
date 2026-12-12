import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { eq, sql } from "drizzle-orm";
import type { ActionGateway, ActionScope, GovernedAction } from "@ownbot/adapter-kit";
import {
  type DatabaseHandle,
  auditEvents,
  createBot,
  createDb,
  deleteUsersByIds,
  insertPolicyRule,
  listAuditEvents,
  users,
} from "@ownbot/db";
import { ActionRefusedError, createActionGateway, createDbAuditStore, createDbPolicySource } from "@ownbot/runner/gateway/gateway.ts";
import { seedBot } from "@ownbot/db/test-seed";

/**
 * govern() against Postgres with fake tools: the decision row
 * is committed before the tool runs, refusals never run it, failures are audited, and nothing the
 * tool receives or throws reaches audit_events.
 */

const enabled = process.env.VERIFY_DATABASE === "1";

describe.skipIf(!enabled)("govern() on Postgres", () => {
  let handle: DatabaseHandle;
  /** A second pool: sees only what the first one committed. */
  let observer: DatabaseHandle;
  let gateway: ActionGateway;
  const actors: string[] = [];

  beforeAll(() => {
    handle = createDb();
    observer = createDb();
    gateway = createActionGateway({
      audit: createDbAuditStore(handle.db),
      policies: createDbPolicySource(handle.db),
    });
  });

  afterAll(async () => {
    if (!handle) return;
    // Audit rows stay (append-only); deleting the users does not touch them.
    if (actors.length > 0) await deleteUsersByIds(handle.db, actors);
    await observer.close();
    await handle.close();
  });

  /** A user with a bot and no policy rules at all (not seedActor: it adds the default rules). */
  async function actor(): Promise<{ userId: string; botId: string; scope: ActionScope }> {
    const userId = crypto.randomUUID();
    await handle.db.insert(users).values({ id: userId, email: `gateway-${userId}@example.com` });
    actors.push(userId);
    const botId = (await seedBot(handle.db, { userId })).id;
    return {
      userId,
      botId,
      scope: { userId, botId, threadId: crypto.randomUUID(), runId: crypto.randomUUID(), initiator: "person" },
    };
  }

  function fakeTool<TResult>(
    execute: GovernedAction<{ query: string }, TResult>["execute"],
    args = { query: "weather" },
  ): GovernedAction<{ query: string }, TResult> & { calls: number } {
    const action = {
      tool: "search",
      intent: "read" as const,
      toolCallId: null,
      target: {},
      args,
      calls: 0,
      async execute(...params: Parameters<typeof execute>) {
        action.calls += 1;
        return execute(...params);
      },
    };
    return action;
  }

  const runRows = (scope: ActionScope) =>
    listAuditEvents(handle.db, {
      userId: scope.userId,
      run: { threadId: scope.threadId!, runId: scope.runId! },
    });

  test("the decision row is committed before the tool runs (read from a second connection)", async () => {
    const { userId, scope } = await actor();
    await insertPolicyRule(handle.db, { userId, effect: "allow", match: { tools: ["search"] } });
    const seen: unknown[] = [];

    const outcome = await gateway.govern(
      scope,
      fakeTool(async (_args, permit) => {
        gateway.redeem(permit);
        const rows = await observer.db.select().from(auditEvents).where(eq(auditEvents.id, permit.auditId));
        seen.push(...rows);
        return "sunny";
      }),
    );

    expect(outcome).toMatchObject({ status: "completed", result: "sunny" });
    expect(seen).toEqual([
      expect.objectContaining({
        eventType: "action.decided",
        decision: "allow",
        decisionSource: "rule",
        carriedOut: true,
        userId,
      }),
    ]);
  });

  test("a throwing tool: action.decided + action.failed, and the original error surfaces", async () => {
    const { userId, scope } = await actor();
    await insertPolicyRule(handle.db, { userId, effect: "allow", match: {} });
    const boom = new TypeError("tool failed");

    await expect(gateway.govern(scope, fakeTool(async () => Promise.reject(boom)))).rejects.toBe(boom);

    const [failed, decided] = await runRows(scope);
    expect(decided).toMatchObject({ eventType: "action.decided", decision: "allow", carriedOut: true });
    expect(failed).toMatchObject({
      eventType: "action.failed",
      decision: "allow",
      carriedOut: true,
      decidedEventId: decided!.id,
      errorName: "TypeError",
    });
  });

  test.each([
    ["no rule at all", "default", async () => {}],
    [
      "no rule matching",
      "default",
      async (userId: string) => {
        await insertPolicyRule(handle.db, { userId, effect: "allow", match: { tools: ["write_file"] } });
      },
    ],
    [
      "a deny matching, with an allow too",
      "rule",
      async (userId: string) => {
        await insertPolicyRule(handle.db, { userId, effect: "allow", match: {} });
        await insertPolicyRule(handle.db, { userId, effect: "deny", match: { intents: ["read"] }, label: "no reads" });
      },
    ],
  ] as const)("%s → ActionRefusedError, the tool never runs, carried_out false", async (_label, source, seed) => {
    const { userId, scope } = await actor();
    await seed(userId);
    const action = fakeTool(async () => "ran");

    const error = await gateway.govern(scope, action).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ActionRefusedError);
    expect(action.calls).toBe(0);
    expect(await runRows(scope)).toEqual([
      expect.objectContaining({
        id: (error as ActionRefusedError).auditId,
        eventType: "action.decided",
        decision: "deny",
        decisionSource: source,
        carriedOut: false,
      }),
    ]);
  });

  test("ask → approval_required, the tool never runs", async () => {
    const { userId, scope } = await actor();
    await insertPolicyRule(handle.db, { userId, effect: "allow", match: {} });
    await insertPolicyRule(handle.db, { userId, effect: "ask", match: { tools: ["search"] } });
    const action = fakeTool(async () => "ran");

    const outcome = await gateway.govern(scope, action);

    expect(outcome.status).toBe("approval_required");
    expect(action.calls).toBe(0);
    expect(await runRows(scope)).toEqual([
      expect.objectContaining({ decision: "ask", decisionSource: "rule", carriedOut: false }),
    ]);
  });

  test("a rule for another bot of the same user does not apply", async () => {
    const { userId, scope } = await actor();
    const other = await createBot(handle.db, { userId, name: "Other" });
    await insertPolicyRule(handle.db, { userId, botId: other.id, effect: "allow", match: {} });
    const action = fakeTool(async () => "ran");

    await expect(gateway.govern(scope, action)).rejects.toBeInstanceOf(ActionRefusedError);
    expect(action.calls).toBe(0);
  });

  test("a sentinel in the args, the result or the error never reaches audit_events", async () => {
    const { userId, scope } = await actor();
    await insertPolicyRule(handle.db, { userId, effect: "allow", match: {} });
    const sentinel = `SENTINEL-${crypto.randomUUID()}`;

    await gateway.govern(scope, fakeTool(async () => `result ${sentinel}`, { query: sentinel }));
    await expect(
      gateway.govern(
        scope,
        fakeTool(async () => {
          throw new Error(`failed on ${sentinel}`);
        }, { query: sentinel }),
      ),
    ).rejects.toThrow(sentinel);

    expect(await runRows(scope)).toHaveLength(3);
    const rows = await handle.db.execute<{ hits: number }>(
      sql`select count(*)::int as hits from audit_events where row_to_json(audit_events)::text like ${`%${sentinel}%`}`,
    );
    expect(rows[0]?.hits).toBe(0);
  });

  test("the decision row cannot be written → the tool never runs", async () => {
    const { userId, scope } = await actor();
    await insertPolicyRule(handle.db, { userId, effect: "allow", match: {} });
    // A run id without a thread id is refused by audit_events_run_has_thread_check.
    const broken: ActionScope = { ...scope, threadId: null };
    const action = fakeTool(async () => "ran");

    await expect(gateway.govern(broken, action)).rejects.toThrow();
    expect(action.calls).toBe(0);
  });
});

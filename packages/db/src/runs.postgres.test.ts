import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { and, asc, eq, sql } from "drizzle-orm";
import { RUN_STATUSES, THREAD_REPLY_EVENT, type RunStatus } from "@ownbot/contracts";
import { createDb, type DatabaseHandle } from "./client.ts";
import { events, externalEffects, runInterrupts, runs, users } from "./schema.ts";
import { appendMessages } from "./repos/messages.ts";
import { createThread } from "./repos/threads.ts";
import { type PendingApproval, RunIdTakenError, ThreadBusyError, createRun, finishRun, transitionRun } from "./repos/runs.ts";
import { IsolationError } from "./scope.ts";
import { seedBot } from "./test-seed.ts";

const enabled = process.env.VERIFY_DATABASE === "1";

/** Postgres SQLSTATE of an error thrown by drizzle (the driver error is the cause). */
function sqlState(error: unknown): string | undefined {
  const cause = (error as { cause?: { code?: string } })?.cause;
  return cause?.code ?? (error as { code?: string })?.code;
}

describe.skipIf(!enabled)("run transitions (compare-and-set)", () => {
  let handle: DatabaseHandle;
  const userId = crypto.randomUUID();
  let botId: string;

  beforeAll(async () => {
    handle = createDb();
    await handle.db.insert(users).values({ id: userId, email: `runs-${userId}@example.com` });
    botId = (await seedBot(handle.db, { userId })).id;
  });

  afterAll(async () => {
    if (!handle) return;
    await handle.db.delete(users).where(eq(users.id, userId));
    await handle.close();
  });

  async function newRun(status: RunStatus = "running") {
    const thread = await createThread(handle.db, { userId, botId });
    return createRun(handle.db, { threadId: thread.id, status });
  }

  async function statusOf(run: { threadId: string; id: string }) {
    const [row] = await handle.db
      .select({ status: runs.status, finishedAt: runs.finishedAt })
      .from(runs)
      .where(and(eq(runs.threadId, run.threadId), eq(runs.id, run.id)));
    return row;
  }

  test("accepts a transition from an allowed status and writes finished_at", async () => {
    const run = await newRun();
    const finishedAt = new Date("2026-10-15T10:00:00.000Z");

    const result = await transitionRun(handle.db, {
      threadId: run.threadId,
      runId: run.id,
      from: ["running"],
      to: "completed",
      finishedAt,
    });

    expect(result.ok).toBe(true);
    expect(await statusOf(run)).toEqual({ status: "completed", finishedAt });
  });

  test("rejects a transition from a status outside `from`: nothing written, current status returned", async () => {
    const run = await newRun();
    await transitionRun(handle.db, {
      threadId: run.threadId,
      runId: run.id,
      from: ["running"],
      to: "cancelled",
      finishedAt: new Date(),
    });
    const before = await statusOf(run);

    const result = await transitionRun(handle.db, {
      threadId: run.threadId,
      runId: run.id,
      from: ["running"],
      to: "completed",
      finishedAt: new Date(),
    });

    expect(result).toEqual({ ok: false, current: "cancelled" });
    expect(await statusOf(run)).toEqual(before);
  });

  test("an empty `from` never writes", async () => {
    const run = await newRun();
    const result = await transitionRun(handle.db, {
      threadId: run.threadId,
      runId: run.id,
      from: [],
      to: "completed",
    });
    expect(result).toEqual({ ok: false, current: "running" });
    expect((await statusOf(run))?.status).toBe("running");
  });

  test("two concurrent terminals on one run: exactly one wins", async () => {
    for (let round = 0; round < 10; round += 1) {
      const run = await newRun();
      const terminals = ["completed", "cancelled", "failed"] as const;
      const results = await Promise.all(
        terminals.map((to) =>
          transitionRun(handle.db, {
            threadId: run.threadId,
            runId: run.id,
            from: ["running"],
            to,
            finishedAt: new Date(),
          }),
        ),
      );
      const winners = results.flatMap((result, index) => (result.ok ? [terminals[index]] : []));
      expect(winners).toHaveLength(1);
      const stored = await statusOf(run);
      expect(stored?.status).toBe(winners[0]);
      for (const result of results) {
        if (!result.ok) expect(result.current).toBe(winners[0]);
      }
    }
  });

  test("a writer blocked on the row lock re-checks the status after the first commits", async () => {
    const run = await newRun();
    const writer = createDb();
    const observer = createDb();
    let blocked: Promise<Awaited<ReturnType<typeof transitionRun>>> | undefined;
    try {
      await handle.db.transaction(async (tx) => {
        const [self] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
        await tx
          .update(runs)
          .set({ status: "completed", finishedAt: new Date() })
          .where(and(eq(runs.threadId, run.threadId), eq(runs.id, run.id)));
        // Independent database sessions keep the lock race valid with a single slot per pool.
        blocked = transitionRun(writer.db, {
          threadId: run.threadId,
          runId: run.id,
          from: ["running"],
          to: "cancelled",
          finishedAt: new Date(),
        });
        await expect
          .poll(
            async () => {
              const [row] = await observer.db.execute<{ waiting: number }>(
                sql`select count(*)::int as waiting from pg_stat_activity where ${self!.pid}::int = any(pg_blocking_pids(pid))`,
              );
              return row?.waiting ?? 0;
            },
            { timeout: 5000, interval: 10 },
          )
          .toBe(1);
      });

      expect(await blocked).toEqual({ ok: false, current: "completed" });
      expect((await statusOf(run))?.status).toBe("completed");
    } finally {
      await Promise.all([writer.close(), observer.close()]);
    }
  });

  test("an unknown run in the thread is reported as current null", async () => {
    const run = await newRun();
    const result = await transitionRun(handle.db, {
      threadId: run.threadId,
      runId: crypto.randomUUID(),
      from: ["running"],
      to: "completed",
    });
    expect(result).toEqual({ ok: false, current: null });
  });

  test("runs_status_check accepts the 8 statuses and rejects anything else", async () => {
    for (const status of RUN_STATUSES) {
      const run = await newRun(status);
      expect((await statusOf(run))?.status).toBe(status);
    }
    const thread = await createThread(handle.db, { userId, botId });
    const error = await handle.db
      .execute(sql`insert into runs (thread_id, status) values (${thread.id}, 'paused')`)
      .then(
        () => undefined,
        (caught: unknown) => caught,
      );
    expect(sqlState(error)).toBe("23514");
  });

  test("one running run per thread: a second is ThreadBusyError, other statuses and threads are free", async () => {
    const first = await newRun("running");
    const error = await createRun(handle.db, { threadId: first.threadId, status: "running" }).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(ThreadBusyError);
    expect((error as ThreadBusyError).threadId).toBe(first.threadId);
    const rows = await handle.db.select({ id: runs.id }).from(runs).where(eq(runs.threadId, first.threadId));
    expect(rows).toEqual([{ id: first.id }]);

    // Not running, or another thread: allowed. Once the first ends, a new run may start.
    await createRun(handle.db, { threadId: first.threadId, status: "completed" });
    await newRun("running");
    await transitionRun(handle.db, { threadId: first.threadId, runId: first.id, from: ["running"], to: "failed" });
    expect((await createRun(handle.db, { threadId: first.threadId, status: "running" })).status).toBe("running");
  });

  test("a duplicate run id is RunIdTakenError, not ThreadBusyError", async () => {
    const run = await newRun("completed");
    const error = await createRun(handle.db, { id: run.id, threadId: run.threadId, status: "completed" }).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).not.toBeInstanceOf(ThreadBusyError);
    // A resend of the same request follows the run its id started (run-requests submit).
    expect(error).toBeInstanceOf(RunIdTakenError);
  });

  async function loggedTypes(threadId: string) {
    const rows = await handle.db
      .select({ type: events.type })
      .from(events)
      .where(eq(events.threadId, threadId))
      .orderBy(asc(events.seq));
    return rows.map((row) => row.type);
  }

  test("finishRun writes the terminal events only when the compare-and-set wins", async () => {
    const run = await newRun();
    const finishedAt = new Date("2026-10-15T10:00:00.000Z");
    const finish = (to: "completed" | "cancelled", type: string) =>
      finishRun(handle.db, {
        threadId: run.threadId,
        userId,
        runId: run.id,
        from: ["running"],
        to,
        finishedAt,
        events: [{ runId: run.id, type, payload: { type } }],
      });

    const won = await finish("completed", "RUN_FINISHED");
    expect(won.ok).toBe(true);
    if (won.ok) {
      expect(won.events.map((event) => [event.type, event.createdAt])).toEqual([
        ["RUN_FINISHED", finishedAt],
      ]);
    }

    expect(await finish("cancelled", "RUN_ERROR")).toEqual({ ok: false, current: "completed" });
    expect(await loggedTypes(run.threadId)).toEqual(["RUN_FINISHED"]);
    expect(await statusOf(run)).toEqual({ status: "completed", finishedAt });
  });

  test("finishRun on another user's thread is refused before anything is written", async () => {
    const run = await newRun();
    await expect(
      finishRun(handle.db, {
        threadId: run.threadId,
        userId: crypto.randomUUID(),
        runId: run.id,
        from: ["running"],
        to: "failed",
        finishedAt: new Date(),
        events: [{ runId: run.id, type: "RUN_ERROR", payload: {} }],
      }),
    ).rejects.toBeInstanceOf(IsolationError);
    expect((await statusOf(run))?.status).toBe("running");
    expect(await loggedTypes(run.threadId)).toEqual([]);
  });

  describe("finishRun to waiting_input", () => {
    async function waitingRun() {
      const run = await newRun();
      await appendMessages(handle.db, {
        threadId: run.threadId,
        userId,
        parentId: null,
        messages: [{ id: "m-anchor", role: "assistant", content: { text: "" }, runId: run.id }],
        createdAt: new Date(),
      });
      const approval = (overrides: Partial<PendingApproval> = {}): PendingApproval => ({
        interruptId: crypto.randomUUID(),
        toolCallId: "call-1",
        anchorMessageId: "m-anchor",
        expiresAt: new Date(Date.now() + 3_600_000),
        tool: "rename_thread",
        intent: "write",
        argsFingerprint: "a".repeat(64),
        decidedAuditId: crypto.randomUUID(),
        ...overrides,
      });
      const finish = (pending: PendingApproval[]) =>
        finishRun(handle.db, {
          threadId: run.threadId,
          userId,
          runId: run.id,
          from: ["running"],
          to: "waiting_input",
          finishedAt: new Date(),
          events: [{ runId: run.id, type: "RUN_FINISHED", payload: { type: "RUN_FINISHED" } }],
          approvals: { botId, pending },
        });
      const rows = async () => ({
        interrupts: await handle.db.select().from(runInterrupts).where(eq(runInterrupts.threadId, run.threadId)),
        effects: await handle.db.select().from(externalEffects).where(eq(externalEffects.threadId, run.threadId)),
      });
      return { run, approval, finish, rows };
    }

    test("records each interrupt (pending) and its effect (intended) with the terminal", async () => {
      const { run, approval, finish, rows } = await waitingRun();
      const first = approval();
      const second = approval({ toolCallId: "call-2" });

      expect((await finish([first, second])).ok).toBe(true);

      const { interrupts, effects } = await rows();
      expect(interrupts.map((row) => [row.id, row.toolCallId, row.status, row.kind, row.reason])).toEqual(
        expect.arrayContaining([
          [first.interruptId, "call-1", "pending", "approval_required", "tool_call"],
          [second.interruptId, "call-2", "pending", "approval_required", "tool_call"],
        ]),
      );
      expect(effects.map((row) => [row.toolCallId, row.status])).toEqual(
        expect.arrayContaining([
          ["call-1", "intended"],
          ["call-2", "intended"],
        ]),
      );
      expect(interrupts.every((row) => effects.some((effect) => effect.id === row.effectId && effect.toolCallId === row.toolCallId))).toBe(true);
      expect((await statusOf(run))?.status).toBe("waiting_input");
      // Each waiting request marks the chat as having something new to read.
      expect(await loggedTypes(run.threadId)).toEqual(["RUN_FINISHED", THREAD_REPLY_EVENT, THREAD_REPLY_EVENT]);
    });

    test("an interrupt that cannot be recorded rolls back the terminal: nothing is written, the run still runs", async () => {
      const { run, approval, finish, rows } = await waitingRun();

      // The second call has no anchor message in the thread: its interrupt violates the FK.
      await expect(finish([approval(), approval({ toolCallId: "call-2", anchorMessageId: "m-missing" })])).rejects.toThrow();

      expect(await rows()).toEqual({ interrupts: [], effects: [] });
      expect((await statusOf(run))?.status).toBe("running");
      expect(await loggedTypes(run.threadId)).toEqual([]);
    });
  });
});

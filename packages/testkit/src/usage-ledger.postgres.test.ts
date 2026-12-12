import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { eq, sql } from "drizzle-orm";
import {
  type UsageRecordInput,
  createThread,
  deleteUsersByIds,
  getLatestRunForThread,
  usageRecords,
} from "@ownbot/db";
import { type AgentRuntime } from "@ownbot/runner/executor/agent-runtime.ts";
import { USAGE_DEFAULT_RANGE_DAYS, USAGE_MAX_RANGE_DAYS, createApp } from "@ownbot/server";
import { RunRegistry } from "@ownbot/runner/executor/run-registry.ts";
import { executeRun } from "@ownbot/runner/executor/run-executor.ts";
import { framesOf } from "@ownbot/runner/executor/internal-runtime.ts";
import { type ScriptedTurns, type ScriptedStep, scriptTurns } from "../fixtures/scripted-turns.ts";
import { type AgentHarness, createAgentHarness, postRun, readSseEvents, runBody, seedActor, asUser } from "@ownbot/testkit";
import { seedBot } from "@ownbot/db/test-seed";

const enabled = process.env.VERIFY_DATABASE === "1";
const PROMPT = "ledger prompt: xin chào, never stored in usage_records";

interface UsageTotalsJson {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number | null;
  usageMissingCalls: number;
  costUnknownCalls: number;
}

interface UsageJson {
  from: string;
  to: string;
  groupBy: "day" | "bot";
  timeZone: string;
  totals: UsageTotalsJson;
  groups: Array<UsageTotalsJson & { day?: string; botId?: string; botName?: string | null; botArchived?: boolean }>;
}

describe.skipIf(!enabled)("usage ledger", () => {
  const emulators: ScriptedTurns[] = [];
  const actors: string[] = [];
  let harness: AgentHarness;

  beforeAll(() => {
    harness = createAgentHarness();
  });

  afterAll(async () => {
    while (emulators.length > 0) await emulators.pop()!.stop();
    if (!harness) return;
    await deleteUsersByIds(harness.db, actors);
    await harness.handle.close();
  });

  async function makeActor(): Promise<string> {
    const id = await seedActor(harness.db);
    actors.push(id);
    return id;
  }

  /** A scripted provider priced at $2 / $4 per million tokens. */
  async function llm(steps: ScriptedStep[]): Promise<{ emulator: ScriptedTurns; runtime: AgentRuntime }> {
    const emulator = scriptTurns(steps);
    emulators.push(emulator);
    const runtime = framesOf(emulator.runtime({ model: "emulator-model", provider: "openai-compatible",
      timeoutMs: 5000,
      priceInPerMTok: 2,
      priceOutPerMTok: 4, }));
    return { emulator, runtime };
  }

  function appWith(runtime: AgentRuntime) {
    return createApp({ durable: false, db: harness.db, runtime });
  }

  async function runOnce(
    app: ReturnType<typeof createApp>,
    userId: string,
    botId?: string,
  ): Promise<string[]> {
    const response = await postRun(app, {
      userId,
      botId,
      body: runBody({
        threadId: crypto.randomUUID(),
        messages: [{ id: crypto.randomUUID(), role: "user", content: PROMPT }],
      }),
    });
    expect(response.status).toBe(200);
    return (await readSseEvents(response)).map((event) => event.type);
  }

  async function rowsOf(userId: string) {
    return harness.db.select().from(usageRecords).where(eq(usageRecords.userId, userId));
  }

  async function getUsage(userId: string, query = ""): Promise<Response> {
    return Promise.resolve(
      harness.app.request(`/api/usage${query}`, { headers: { ...asUser(userId) } }),
    );
  }

  const usage = { prompt_tokens: 1_000, completion_tokens: 250, total_tokens: 1_250 };

  test("one row per emulator call, with the run's ids, provider, model, tokens and priced cost", async () => {
    const userId = await makeActor();
    const { emulator, runtime } = await llm([
      { response: { kind: "stream", chunks: ["Hi", "!"], usage } },
    ]);
    const app = appWith(runtime);

    for (let index = 0; index < 3; index += 1) {
      expect((await runOnce(app, userId)).at(-1)).toBe("RUN_FINISHED");
    }

    const rows = await rowsOf(userId);
    expect(rows).toHaveLength(emulator.requests.length);
    expect(rows).toHaveLength(3);
    const bot = await seedBot(harness.db, { userId });
    for (const row of rows) {
      expect(row).toMatchObject({
        botId: bot.id,
        source: "llm_call",
        provider: "openai-compatible",
        model: "emulator-model",
        inputTokens: 1_000,
        outputTokens: 250,
        costUsd: 0.003, // 1000 × $2/M + 250 × $4/M
        usageMissing: false,
      });
      const run = await getLatestRunForThread(harness.db, { threadId: row.threadId });
      expect(run?.id).toBe(row.runId);
    }
    expect(JSON.stringify(rows)).not.toContain("xin chào");
  });

  test("a provider that reports no usage → usage_missing, null tokens and cost", async () => {
    const userId = await makeActor();
    const { runtime } = await llm([{ response: { kind: "stream", chunks: ["no usage"] } }]);

    expect((await runOnce(appWith(runtime), userId)).at(-1)).toBe("RUN_FINISHED");

    expect(await rowsOf(userId)).toMatchObject([
      { usageMissing: true, inputTokens: null, outputTokens: null, costUsd: null },
    ]);
  });

  test("failed runs (HTTP error, mid-stream error) are still recorded", async () => {
    const userId = await makeActor();
    const { emulator, runtime } = await llm([
      { response: { kind: "error", status: 401, message: "bad key" } },
      { response: { kind: "midstream-error", chunks: ["par", "tial"], errorMessage: "boom" } },
    ]);
    const app = appWith(runtime);

    expect((await runOnce(app, userId)).at(-1)).toBe("RUN_ERROR");
    expect((await runOnce(app, userId)).at(-1)).toBe("RUN_ERROR");

    const rows = await rowsOf(userId);
    expect(emulator.requests).toHaveLength(2);
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row).toMatchObject({ usageMissing: true, inputTokens: null, costUsd: null });
      const run = await getLatestRunForThread(harness.db, { threadId: row.threadId });
      expect(run?.status).toBe("failed");
    }
  });

  test("a run stopped mid-stream is still recorded", async () => {
    const userId = await makeActor();
    const { emulator, runtime } = await llm([
      { response: {
        kind: "stream",
        chunks: ["a", "b"],
        usage,
        async afterText(signal) {
          if (!signal.aborted) {
            await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
          }
          signal.throwIfAborted();
        },
      } },
    ]);
    const bot = await seedBot(harness.db, { userId });
    const thread = await createThread(harness.db, { userId, botId: bot.id });
    const runs = new RunRegistry({ db: harness.db });
    const runId = crypto.randomUUID();

    const events = executeRun(
      { db: harness.db, runtime, runs },
      {
        actorId: userId,
        bot,
        thread,
        runId,
        userMessages: [{ id: crypto.randomUUID(), text: PROMPT }],
      },
    );
    // Mid-stream: the provider call is in flight once its first token reached the client.
    for await (const event of events) {
      if (event.type === "TEXT_MESSAGE_CONTENT") {
        expect(runs.stop({ threadId: thread.id, runId, reason: "stop" })).toBe("stopping");
      }
    }
    await emulator.requests[0]?.closed;

    expect((await getLatestRunForThread(harness.db, { threadId: thread.id }))?.status).toBe("cancelled");
    expect(emulator.requests[0]?.clientAborted).toBe(true);
    expect(await rowsOf(userId)).toMatchObject([
      { threadId: thread.id, runId, botId: bot.id, usageMissing: true, inputTokens: null, outputTokens: null, costUsd: null },
    ]);
  });

  test("the run still completes when the usage insert throws, and when it never returns", async () => {
    const userId = await makeActor();
    const { runtime } = await llm([{ response: { kind: "stream", chunks: ["still here"], usage } }]);
    const bot = await seedBot(harness.db, { userId });
    const writers: Array<(record: UsageRecordInput) => Promise<void>> = [
      () => Promise.reject(new Error("insert failed")),
      () => {
        throw new Error("insert failed synchronously");
      },
      // Never settles: the run waits USAGE_WRITE_TIMEOUT_MS at most.
      () => new Promise<void>(() => {}),
    ];

    for (const writeUsage of writers) {
      const thread = await createThread(harness.db, { userId, botId: bot.id });
      const types: string[] = [];
      for await (const event of executeRun(
        { db: harness.db, runtime, writeUsage },
        {
          actorId: userId,
          bot,
          thread,
          runId: crypto.randomUUID(),
          userMessages: [{ id: crypto.randomUUID(), text: PROMPT }],
        },
      )) {
        types.push(event.type);
      }
      expect(types.at(-1)).toBe("RUN_FINISHED");
      expect((await getLatestRunForThread(harness.db, { threadId: thread.id }))?.status).toBe("completed");
    }
    expect(await rowsOf(userId)).toEqual([]);
  });

  test("archiving a bot keeps its rows; GET /api/usage groupBy=bot still shows it", async () => {
    const userId = await makeActor();
    const { runtime } = await llm([{ response: { kind: "stream", chunks: ["ok"], usage } }]);
    const app = appWith(runtime);
    const created = await app.request("/api/bots", {
      method: "POST",
      headers: { "content-type": "application/json", ...asUser(userId) },
      body: JSON.stringify({ name: "Short-lived" }),
    });
    const botId = ((await created.json()) as { bot: { id: string } }).bot.id;

    await runOnce(app, userId, botId);
    await runOnce(app, userId, botId);
    await runOnce(app, userId);
    const archived = await app.request(`/api/bots/${botId}`, {
      method: "DELETE",
      headers: { ...asUser(userId) },
    });
    expect(archived.status).toBe(204);

    expect((await rowsOf(userId)).filter((row) => row.botId === botId)).toHaveLength(2);
    const body = (await (await getUsage(userId, "?groupBy=bot")).json()) as UsageJson;
    expect(body.groups.find((group) => group.botId === botId)).toMatchObject({
      botName: "Short-lived",
      botArchived: true,
      calls: 2,
      inputTokens: 2_000,
    });
    expect(body.totals.calls).toBe(3);
  });

  test("GET /api/usage totals match the rows, by day and by bot; days are UTC", async () => {
    const userId = await makeActor();
    const bot = await seedBot(harness.db, { userId });
    const otherBot = crypto.randomUUID();
    const at = (iso: string, extra: Partial<typeof usageRecords.$inferInsert> = {}) => ({
      userId,
      botId: bot.id,
      threadId: crypto.randomUUID(),
      runId: crypto.randomUUID(),
      source: "llm_call" as const,
      provider: "openai-compatible",
      model: "m",
      inputTokens: 100,
      outputTokens: 10,
      costUsd: 0.5,
      usageMissing: false,
      createdAt: new Date(iso),
      ...extra,
    });
    await harness.db.insert(usageRecords).values([
      at("2026-06-01T23:30:00Z"),
      at("2026-06-02T00:30:00Z", { botId: otherBot }),
      at("2026-06-02T10:00:00Z", { inputTokens: null, outputTokens: null, costUsd: null, usageMissing: true }),
      at("2026-06-03T00:00:00Z"), // outside the range below
    ]);

    const byDay = (await (await getUsage(userId, "?from=2026-06-01&to=2026-06-02")).json()) as UsageJson;
    expect(byDay).toMatchObject({ from: "2026-06-01", to: "2026-06-02", groupBy: "day", timeZone: "UTC" });
    expect(byDay.groups.map(({ day, calls }) => ({ day, calls }))).toEqual([
      { day: "2026-06-01", calls: 1 },
      { day: "2026-06-02", calls: 2 },
    ]);

    const [expected] = await harness.db.execute<{
      calls: number;
      input: number;
      output: number;
      cost: string;
      missing: number;
    }>(sql`
      select count(*)::int as calls, sum(input_tokens)::int as input, sum(output_tokens)::int as output,
             sum(cost_usd)::text as cost, (count(*) filter (where usage_missing))::int as missing
      from usage_records where user_id = ${userId}
        and created_at >= '2026-06-01T00:00:00Z' and created_at < '2026-06-03T00:00:00Z'
    `);
    expect(byDay.totals).toEqual({
      calls: expected!.calls,
      inputTokens: expected!.input,
      outputTokens: expected!.output,
      costUsd: Number(expected!.cost),
      usageMissingCalls: expected!.missing,
      costUnknownCalls: 1,
    });

    const byBot = (await (await getUsage(userId, "?from=2026-06-01&to=2026-06-02&groupBy=bot")).json()) as UsageJson;
    expect(byBot.totals).toEqual(byDay.totals);
    const sum = (key: keyof UsageTotalsJson) =>
      byBot.groups.reduce((total, group) => total + (group[key] ?? 0), 0);
    expect({ calls: sum("calls"), inputTokens: sum("inputTokens"), costUsd: sum("costUsd") }).toEqual({
      calls: byBot.totals.calls,
      inputTokens: byBot.totals.inputTokens,
      costUsd: byBot.totals.costUsd,
    });
    expect(byBot.groups.find((group) => group.botId === otherBot)).toMatchObject({ botName: null, calls: 1 });
  });

  test("user B never sees user A's usage", async () => {
    const userA = await makeActor();
    const userB = await makeActor();
    const { runtime } = await llm([{ response: { kind: "stream", chunks: ["A only"], usage } }]);
    await runOnce(appWith(runtime), userA);

    const a = (await (await getUsage(userA, "?groupBy=bot")).json()) as UsageJson;
    expect(a.totals.calls).toBe(1);
    for (const groupBy of ["day", "bot"]) {
      const response = await getUsage(userB, `?groupBy=${groupBy}`);
      expect(response.status).toBe(200);
      const b = (await response.json()) as UsageJson;
      expect(b.groups).toEqual([]);
      expect(b.totals.calls).toBe(0);
    }
  });

  test("defaults: the last 30 UTC days ending today, grouped by day", async () => {
    const userId = await makeActor();
    const body = (await (await getUsage(userId)).json()) as UsageJson;
    const today = new Date().toISOString().slice(0, 10);
    const from = new Date(Date.parse(`${today}T00:00:00Z`) - (USAGE_DEFAULT_RANGE_DAYS - 1) * 86_400_000)
      .toISOString()
      .slice(0, 10);

    expect(body).toMatchObject({ from, to: today, groupBy: "day", timeZone: "UTC" });
  });

  test("empty usage preserves the exact JSON response for each grouping", async () => {
    const userId = await makeActor();
    for (const groupBy of ["day", "bot"]) {
      const response = await getUsage(userId, `?from=2026-01-01&to=2026-01-02&groupBy=${groupBy}`);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("application/json");
      expect(await response.text()).toBe(JSON.stringify({
        from: "2026-01-01", to: "2026-01-02", groupBy, timeZone: "UTC",
        totals: { calls: 0, inputTokens: 0, outputTokens: 0, costUsd: null, usageMissingCalls: 0, costUnknownCalls: 0 },
        groups: [],
      }));
    }
  });

  test("bad parameters → 400", async () => {
    const userId = await makeActor();
    const maxFrom = new Date(Date.parse("2026-12-31T00:00:00Z") - (USAGE_MAX_RANGE_DAYS - 1) * 86_400_000)
      .toISOString()
      .slice(0, 10);
    expect((await getUsage(userId, `?from=${maxFrom}&to=2026-12-31`)).status).toBe(200);

    const bad = [
      "?from=2026-13-01",
      "?from=2026-02-30&to=2026-03-01",
      "?from=2026-1-01",
      "?from=2026-01-01T00:00:00Z",
      "?from=",
      "?from=yesterday",
      "?from=2026-03-02&to=2026-03-01",
      `?from=2025-12-29&to=2026-12-31`, // 368 days
      `?from=${new Date(Date.parse(`${maxFrom}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10)}&to=2026-12-31`,
      "?groupBy=week",
      "?groupBy=",
      "?groupBy=day&groupBy=bot",
      "?from=2026-01-01&from=2026-01-02",
      "?userId=00000000-0000-0000-0000-000000000000",
      "?from=1969-12-31&to=1970-01-01",
    ];
    for (const query of bad) {
      const response = await getUsage(userId, query);
      expect({ query, status: response.status }).toEqual({ query, status: 400 });
      expect(await response.json()).toEqual({ error: "invalid_query" });
    }
  });
});

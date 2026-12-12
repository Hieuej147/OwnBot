import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createDb, type DatabaseHandle } from "./client.ts";
import { archiveBot, createBot } from "./repos/bots.ts";
import { deleteUsersByIds } from "./repos/users.ts";
import {
  type UsageBotGroup,
  type UsageRecordInput,
  insertUsageRecord,
  summarizeUsage,
} from "./repos/usage.ts";
import { type NewUsageRecord, usageRecords, users } from "./schema.ts";

const enabled = process.env.VERIFY_DATABASE === "1";
const runTag = `${process.pid}-${Date.now()}`;

describe.skipIf(!enabled)("usage ledger repo", () => {
  let handle: DatabaseHandle;
  const userA = crypto.randomUUID();
  const userB = crypto.randomUUID();
  let botA1: string;
  let botA2: string;
  let botB: string;
  /** A bot id with no bots row: the ledger keeps rows of a bot that is gone. */
  const goneBot = crypto.randomUUID();

  function record(userId: string, botId: string, usage: Partial<UsageRecordInput> = {}): UsageRecordInput {
    return {
      userId,
      botId,
      threadId: crypto.randomUUID(),
      runId: crypto.randomUUID(),
      source: "llm_call",
      provider: "openai-compatible",
      model: "emulator",
      inputTokens: 10,
      outputTokens: 5,
      costUsd: 0.25,
      usageMissing: false,
      ...usage,
    };
  }

  function row(
    userId: string,
    botId: string,
    createdAt: string,
    usage: Partial<UsageRecordInput> = {},
  ): NewUsageRecord {
    return { ...record(userId, botId, usage), createdAt: new Date(createdAt) };
  }

  beforeAll(async () => {
    handle = createDb();
    await handle.db.insert(users).values([
      { id: userA, email: `usage-a-${runTag}@example.com` },
      { id: userB, email: `usage-b-${runTag}@example.com` },
    ]);
    botA1 = (await createBot(handle.db, { userId: userA, name: "Writer" })).id;
    botA2 = (await createBot(handle.db, { userId: userA, name: "Coder" })).id;
    botB = (await createBot(handle.db, { userId: userB, name: "B's bot" })).id;

    await handle.db.insert(usageRecords).values([
      // 23:59:59.999 UTC on the 1st and 00:00 UTC on the 2nd fall on different UTC days.
      row(userA, botA1, "2026-03-01T23:59:59.999Z"),
      row(userA, botA1, "2026-03-02T00:00:00.000Z", { inputTokens: 100, outputTokens: 50, costUsd: 1.5 }),
      row(userA, botA2, "2026-03-02T12:00:00.000Z", {
        inputTokens: null,
        outputTokens: null,
        costUsd: null,
        usageMissing: true,
      }),
      row(userA, botA2, "2026-03-03T08:00:00.000Z", { costUsd: null }),
      row(userA, goneBot, "2026-03-03T09:00:00.000Z", { inputTokens: 1, outputTokens: 1, costUsd: 0.000001 }),
      // Outside the range on both ends.
      row(userA, botA1, "2026-02-28T23:59:59.999Z"),
      row(userA, botA1, "2026-03-04T00:00:00.000Z"),
      // Another user, inside the range, on a bot id user A also has rows for.
      row(userB, botB, "2026-03-02T10:00:00.000Z", { inputTokens: 999, outputTokens: 999, costUsd: 99 }),
      row(userB, botA1, "2026-03-02T10:00:00.000Z", { inputTokens: 999, outputTokens: 999, costUsd: 99 }),
    ]);
  });

  afterAll(async () => {
    if (!handle) return;
    await deleteUsersByIds(handle.db, [userA, userB]);
    await handle.close();
  });

  const range = { from: "2026-03-01", to: "2026-03-03" };

  test("by day: UTC days, only the actor's rows, inclusive range; totals equal the sum of the days", async () => {
    const summary = await summarizeUsage(handle.db, { userId: userA, ...range, groupBy: "day" });

    expect(summary.groups).toEqual([
      { day: "2026-03-01", calls: 1, inputTokens: 10, outputTokens: 5, costUsd: 0.25, usageMissingCalls: 0, costUnknownCalls: 0 },
      { day: "2026-03-02", calls: 2, inputTokens: 100, outputTokens: 50, costUsd: 1.5, usageMissingCalls: 1, costUnknownCalls: 1 },
      { day: "2026-03-03", calls: 2, inputTokens: 11, outputTokens: 6, costUsd: 0.000001, usageMissingCalls: 0, costUnknownCalls: 1 },
    ]);
    expect(summary.totals).toEqual({
      calls: 5,
      inputTokens: 121,
      outputTokens: 61,
      costUsd: 1.750001,
      usageMissingCalls: 1,
      costUnknownCalls: 2,
    });
  });

  test("by bot: archived and missing bots keep their rows; another user's bot name never shows", async () => {
    await archiveBot(handle.db, { botId: botA2, userId: userA });
    const summary = await summarizeUsage(handle.db, { userId: userA, ...range, groupBy: "bot" });
    const groups = summary.groups as UsageBotGroup[];

    expect(groups.map(({ botId, botName, botArchived, calls }) => ({ botId, botName, botArchived, calls }))).toEqual(
      [
        { botId: botA1, botName: "Writer", botArchived: false, calls: 2 },
        { botId: botA2, botName: "Coder", botArchived: true, calls: 2 },
        { botId: goneBot, botName: null, botArchived: false, calls: 1 },
      ].sort((a, b) => b.calls - a.calls || a.botId.localeCompare(b.botId)),
    );
    expect(summary.totals.calls).toBe(5);

    // User B has a row naming user A's bot id: it is B's row, but A's bot name stays hidden.
    const other = await summarizeUsage(handle.db, { userId: userB, ...range, groupBy: "bot" });
    const otherGroups = other.groups as UsageBotGroup[];
    expect(otherGroups.find((group) => group.botId === botA1)?.botName).toBeNull();
    expect(otherGroups.find((group) => group.botId === botB)?.botName).toBe("B's bot");
    expect(other.totals.inputTokens).toBe(1998);
  });

  test("no rows in range: empty groups and zero totals with an unknown cost", async () => {
    const summary = await summarizeUsage(handle.db, {
      userId: userA,
      from: "2020-01-01",
      to: "2020-01-31",
      groupBy: "day",
    });
    expect(summary).toEqual({
      groups: [],
      totals: { calls: 0, inputTokens: 0, outputTokens: 0, costUsd: null, usageMissingCalls: 0, costUnknownCalls: 0 },
    });
  });

  test("filters by the provider on each call, including when one bot used multiple providers", async () => {
    const time = "2026-04-01T12:00:00.000Z";
    await handle.db.insert(usageRecords).values([
      row(userA, botA1, time, { provider: "claude", inputTokens: 10 }),
      row(userA, botA1, time, { provider: "codex", inputTokens: 20 }),
      row(userA, botA2, time, { provider: "codex", inputTokens: 30 }),
      row(userA, botA2, time, { provider: "claude", source: "run", inputTokens: 40 }),
      row(userB, botA1, time, { provider: "claude", inputTokens: 50 }),
    ]);
    for (const groupBy of ["day", "bot"] as const) {
      const summary = await summarizeUsage(handle.db, {
        userId: userA, from: "2026-04-01", to: "2026-04-01", groupBy, provider: "claude",
      });
      expect(summary.totals).toMatchObject({ calls: 1, inputTokens: 10 });
      expect(summary.groups).toMatchObject([groupBy === "day" ? { day: "2026-04-01" } : { botId: botA1 }]);
    }
  });

  test("insertUsageRecord writes a row; the checks reject a bad source, negative counts and tokens on a missing usage", async () => {
    const base = record(userA, botA1);
    await insertUsageRecord(handle.db, base);
    // Written now, so today's UTC day; the fixed-date rows above are all in March.
    const today = new Date().toISOString().slice(0, 10);
    const summary = await summarizeUsage(handle.db, { userId: userA, from: today, to: today, groupBy: "day" });
    expect(summary.groups).toEqual([
      { day: today, calls: 1, inputTokens: 10, outputTokens: 5, costUsd: 0.25, usageMissingCalls: 0, costUnknownCalls: 0 },
    ]);

    const rejected = async (input: UsageRecordInput): Promise<string | undefined> => {
      try {
        await insertUsageRecord(handle.db, input);
        return undefined;
      } catch (error) {
        return (error as { cause?: { constraint_name?: string } }).cause?.constraint_name;
      }
    };
    expect(await rejected({ ...base, source: "bogus" as "run" })).toBe("usage_records_source_check");
    expect(await rejected({ ...base, outputTokens: -1 })).toBe("usage_records_non_negative_check");
    expect(await rejected({ ...base, costUsd: -0.01 })).toBe("usage_records_non_negative_check");
    expect(await rejected({ ...base, usageMissing: true })).toBe(
      "usage_records_missing_has_no_tokens_check",
    );
  });
});

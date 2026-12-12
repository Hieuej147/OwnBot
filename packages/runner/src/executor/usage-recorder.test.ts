import { describe, expect, onTestFinished, test } from "vitest";
import type { UsageRecordInput } from "@ownbot/db";
import { captureLogs } from "../logging/memory-sink.ts";
import { createUsageRecorder } from "./usage-recorder.ts";

const run = {
  userId: crypto.randomUUID(),
  botId: crypto.randomUUID(),
  threadId: crypto.randomUUID(),
  runId: crypto.randomUUID(),
};

const call = {
  provider: "openrouter",
  model: "some/model",
  inputTokens: 12,
  outputTokens: 4,
  costUsd: 0.5,
};

describe("createUsageRecorder", () => {
  test("writes one llm_call row with the run's ids; usage_missing only when both counts are null", async () => {
    const written: UsageRecordInput[] = [];
    const record = createUsageRecorder({ run, write: async (row) => void written.push(row) });

    await record(call);
    await record({ ...call, inputTokens: null, outputTokens: null, costUsd: null });

    expect(written).toEqual([
      { ...run, source: "llm_call", ...call, usageMissing: false },
      {
        ...run,
        source: "llm_call",
        provider: "openrouter",
        model: "some/model",
        inputTokens: null,
        outputTokens: null,
        costUsd: null,
        usageMissing: true,
      },
    ]);
  });

  test.each([
    ["rejects", () => Promise.reject(new TypeError("insert failed: secret prompt text"))],
    [
      "throws synchronously",
      () => {
        throw new RangeError("insert failed: secret prompt text");
      },
    ],
  ])("a writer that %s → resolves and logs metadata only", async (_label, write) => {
    const logs = captureLogs();
    onTestFinished(() => logs.restore());
    const record = createUsageRecorder({ run, write });

    await expect(record(call)).resolves.toBeUndefined();

    const lines = logs.events;
    expect(lines).toHaveLength(1);
    expect(lines[0]).toEqual({
      event: "usage.write_failed",
      threadId: run.threadId,
      runId: run.runId,
      reason: "error",
      errorName: expect.stringMatching(/^(TypeError|RangeError)$/),
    });
    expect(logs.output()).not.toContain("secret");
  });

  test("a writer that never settles → resolves after the timeout and logs it", async () => {
    const logs = captureLogs();
    onTestFinished(() => logs.restore());
    const record = createUsageRecorder({ run, write: () => new Promise(() => {}), timeoutMs: 20 });

    const started = Date.now();
    await record(call);

    expect(Date.now() - started).toBeLessThan(1_000);
    expect(logs.events).toEqual([
      { event: "usage.write_failed", threadId: run.threadId, runId: run.runId, reason: "timeout" },
    ]);
  });
});

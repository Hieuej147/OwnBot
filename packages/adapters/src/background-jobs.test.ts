import { afterEach, describe, expect, test, vi } from "vitest";
import { backgroundJobKey, type BackgroundJobHandlers } from "@ownbot/adapter-kit";
import type { Pool } from "pg";
import { run } from "graphile-worker";
import { GraphileJobPublisher, GraphileJobWorkerHost, createQueueLogger } from "./background-jobs.ts";

vi.mock("graphile-worker", async (original) => ({ ...await original<typeof import("graphile-worker")>(), run: vi.fn() }));
afterEach(() => vi.clearAllMocks());

const handlers: BackgroundJobHandlers = { "task.start": async () => {}, "task.continue": async () => {}, "task.notice": async () => {}, "remote.delete": async () => {}, "run.continue": async () => {}, "routine.recover": async () => {}, "routine.wakeup": async () => {}, "messaging.deliver": async () => {}, "bot.delivery": async () => {}, "chat.queue": async () => {}, "bot.reply": async () => {}, "channel.task": async () => {}, "channel.result": async () => {}, "channel.route": async () => {}, "channel.summary": async () => {}, "memory.review": async () => {}, "memory.sync": async () => {}, "teach.expire": async () => {} };

describe("queue lifecycle and logging", () => {
  test("transactional publication retains the serial queue, revision flag, and retry backoff", async () => {
    const userId = "00000000-0000-4000-8000-000000000001";
    const threadId = "00000000-0000-4000-8000-000000000002";
    const botId = "00000000-0000-4000-8000-000000000003";
    const job = { name: "memory.review", payload: { userId, threadId, botId } } as const;
    const receipt = { userId, revision: 2, key: backgroundJobKey(job) };
    const input = { job, receipt };
    const availableAt = new Date("2026-01-01T10:00:00.000Z");
    const transaction = vi.fn()
      .mockResolvedValueOnce([{ present: true }])
      .mockResolvedValueOnce([{ present: false }])
      .mockResolvedValue([]);
    const publisher = new GraphileJobPublisher({} as Pool, vi.fn());

    await publisher.enqueue(input, { availableAt, maxAttempts: 5, ifMissing: true }, transaction);
    expect(transaction).toHaveBeenCalledTimes(1);

    await publisher.enqueue(input, { availableAt, maxAttempts: 5, ifMissing: true }, transaction);
    const [statement, taskName, payload, ...options] = transaction.mock.calls[2]!;
    expect(statement.join("?")).toContain("graphile_worker.add_job");
    expect(taskName).toBe("memory.review");
    expect(JSON.parse(payload)).toEqual(input);
    expect(options).toEqual([`memory.review:${userId}`, availableAt.toISOString(), 5, receipt.key, "ownbot_revision_2"]);

    await publisher.cancel(receipt, transaction);
    expect(transaction.mock.lastCall?.[0].join("?")).toContain("graphile_worker.remove_job");
    expect(transaction.mock.lastCall?.slice(1)).toEqual([receipt.key]);
  });

  test("library messages and metadata never reach the application sink", () => {
    const report = vi.fn();
    createQueueLogger(report).error("secret payload and signed headers", { error: new Error("secret credentials") });
    expect(report.mock.calls).toEqual([[{ event: "queue.message", level: "error" }]]);
  });

  test("a runner failure rejects completion and signals the composition root", async () => {
    let fail!: (error: Error) => void;
    const promise = new Promise<void>((_resolve, reject) => { fail = reject; });
    const fatal = vi.fn();
    vi.mocked(run).mockResolvedValue({ promise, stop: vi.fn() } as unknown as Awaited<ReturnType<typeof run>>);
    const host = new GraphileJobWorkerHost({} as Pool, { isCurrent: async () => true, report: vi.fn(), onFatal: fatal });
    await host.start(handlers);
    fail(new Error("database credentials must not escape"));
    await expect(host.completion).rejects.toThrow("Background worker stopped unexpectedly");
    expect(fatal).toHaveBeenCalledOnce();
    // A failed runner is visible even when shutdown subsequently observes it.
    await expect(host.stop()).rejects.toThrow("Background worker stopped unexpectedly");
  });

  test("graceful stop awaits the runner and does not signal a fatal exit", async () => {
    let finish!: () => void;
    const promise = new Promise<void>((resolve) => { finish = resolve; });
    const stop = vi.fn(async () => { finish(); });
    const fatal = vi.fn();
    vi.mocked(run).mockResolvedValue({ promise, stop } as unknown as Awaited<ReturnType<typeof run>>);
    const host = new GraphileJobWorkerHost({} as Pool, { isCurrent: async () => true, report: vi.fn(), onFatal: fatal });
    await Promise.all([host.start(handlers), host.start(handlers)]);
    expect(run).toHaveBeenCalledOnce();
    await host.stop();
    expect(stop).toHaveBeenCalledOnce();
    expect(fatal).not.toHaveBeenCalled();
    await host.completion;
  });
});

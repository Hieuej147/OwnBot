import { afterEach, describe, expect, test, vi } from "vitest";
import { type BackgroundJobHandlers } from "@ownbot/adapter-kit";
import type { Pool } from "pg";
import { run } from "graphile-worker";
import { GraphileJobWorkerHost, createQueueLogger } from "./background-jobs.ts";

vi.mock("graphile-worker", async (original) => ({ ...await original<typeof import("graphile-worker")>(), run: vi.fn() }));
afterEach(() => vi.clearAllMocks());

const handlers: BackgroundJobHandlers = { "run.continue": async () => {}, "routine.recover": async () => {}, "routine.wakeup": async () => {}, "messaging.deliver": async () => {}, "bot.delivery": async () => {}, "chat.queue": async () => {}, "bot.reply": async () => {}, "channel.task": async () => {}, "channel.result": async () => {}, "channel.route": async () => {}, "channel.summary": async () => {}, "memory.review": async () => {}, "memory.sync": async () => {}, "teach.expire": async () => {} };

describe("queue lifecycle and logging", () => {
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

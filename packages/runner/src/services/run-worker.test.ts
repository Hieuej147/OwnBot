import type { JobWorkerHost } from "@ownbot/adapter-kit";
import { claimRunLease, getThreadForUser, heartbeatRunLease, loadExecutionIntent, readRunLease, type Db } from "@ownbot/db";
import { expect, test, vi } from "vitest";
import { startClaimedRun } from "../executor/run-executor.ts";
import { RunRegistry } from "../executor/run-registry.ts";
import { createRunWorker } from "./run-worker.ts";

vi.mock("@ownbot/db", async (original) => ({
  ...await original<typeof import("@ownbot/db")>(),
  claimRunLease: vi.fn(),
  getThreadForUser: vi.fn(),
  loadExecutionIntent: vi.fn(),
  markRoutineExecutionStarted: async () => {},
  retireBackgroundJob: async () => true,
  heartbeatRunLease: vi.fn(async () => ({ stopRequested: false })),
  readRunLease: vi.fn(async () => ({ stopRequested: false })),
  getAccessibleBot: async (_db: unknown, { botId }: { botId: string }) => ({ id: botId, provider: null, archivedAt: null, memberPrivate: false, memberEdited: false }),
}));

vi.mock("../executor/run-executor.ts", async (original) => ({
  ...await original<typeof import("../executor/run-executor.ts")>(),
  startClaimedRun: vi.fn(),
}));

test.each(["stop", "transient", "lost", "stalled"] as const)("the run monitor handles %s lease checks", async (scenario) => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "performance"] });
  vi.clearAllMocks();
  const db = {} as Db;
  const runs = new RunRegistry({ db });
  const stop = vi.spyOn(runs, "stop");
  const host: JobWorkerHost = { start: async () => {}, stop: async () => {}, completion: Promise.resolve() };
  const worker = createRunWorker({ db, runs, host });
  const scope = { userId: crypto.randomUUID(), threadId: crypto.randomUUID(), runId: crypto.randomUUID() };
  const receipt = { userId: scope.userId, key: "test-run", revision: 1 };
  vi.mocked(claimRunLease).mockResolvedValue({ ...scope, owner: crypto.randomUUID(), fence: 1 });
  vi.mocked(getThreadForUser).mockResolvedValue({ botId: crypto.randomUUID() } as NonNullable<Awaited<ReturnType<typeof getThreadForUser>>>);
  vi.mocked(loadExecutionIntent).mockResolvedValue({ bot: { provider: null } } as NonNullable<Awaited<ReturnType<typeof loadExecutionIntent>>>);
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  vi.mocked(startClaimedRun).mockImplementation(() => {
    enter();
    return blocked;
  });

  const running = worker.handlers["run.continue"](scope, receipt);
  try {
    await entered;
    if (scenario === "transient") {
      vi.mocked(readRunLease).mockRejectedValueOnce(new Error("Database connection was reset"));
      vi.mocked(heartbeatRunLease).mockRejectedValueOnce(new Error("Database connection was reset"));
      await vi.advanceTimersByTimeAsync(11_000);
      expect(heartbeatRunLease).toHaveBeenCalledTimes(2);
      expect(stop).not.toHaveBeenCalled();
      return;
    }
    if (scenario === "lost") {
      vi.mocked(readRunLease).mockResolvedValueOnce(undefined);
      await vi.advanceTimersByTimeAsync(500);
      expect(stop).toHaveBeenCalledExactlyOnceWith({ ...scope, reason: "shutdown" });
      return;
    }
    if (scenario === "stalled") {
      vi.mocked(heartbeatRunLease).mockImplementationOnce(() => blocked.then(() => ({ stopRequested: false })));
      await vi.advanceTimersByTimeAsync(29_999);
      expect(stop).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(stop).toHaveBeenCalledExactlyOnceWith({ ...scope, reason: "shutdown" });
      return;
    }
    await vi.advanceTimersByTimeAsync(30_000);
    expect(heartbeatRunLease).toHaveBeenCalledTimes(3);
    expect(readRunLease).toHaveBeenCalledTimes(57);
    expect(stop).not.toHaveBeenCalled();

    vi.mocked(readRunLease).mockResolvedValueOnce({ stopRequested: true });
    await vi.advanceTimersByTimeAsync(500);
    expect(stop).toHaveBeenCalledExactlyOnceWith({ ...scope, reason: "stop" });
  } finally {
    release();
    await running;
    vi.useRealTimers();
  }
});

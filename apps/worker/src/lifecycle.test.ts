import { compactExpiredTextDeltas, heartbeatWorker, purgeExpiredAuditEvents, purgeExpiredMobileSignIns, reconcileRoutineNotifications, type DatabaseHandle, type Db } from "@ownbot/db";
import { SANDBOX_IDLE_MS } from "@ownbot/contracts";
import { afterEach, expect, test, vi } from "vitest";
import { FakeSandboxProvider } from "@ownbot/adapters";
import { captureLogs } from "@ownbot/runner/logging/memory-sink.ts";
import { createSandboxLifecycle } from "@ownbot/runner/sandbox/lifecycle.ts";
import { createWorkerLifecycle, readAuditRetentionDays, readEventDeltaRetentionDays } from "./lifecycle.ts";

const storage = vi.hoisted(() => ({
  claimIdleBotComputers: vi.fn(),
  beginBotComputerStop: vi.fn(),
  releaseBotComputer: vi.fn(),
}));
vi.mock("@ownbot/db", () => ({
  ...storage,
  ROUTINE_OUTCOME_CHANNEL: "ownbot_routine_outcomes",
  compactExpiredTextDeltas: vi.fn(async () => 0),
  heartbeatWorker: vi.fn(async () => {}),
  promoteQueuedRoutineExecutions: vi.fn(async () => {}),
  purgeExpiredAuditEvents: vi.fn(async () => ({ count: 0, cutoff: new Date("2026-01-01T00:00:00Z") })),
  purgeExpiredMobileSignIns: vi.fn(async () => {}),
  reconcileRoutineNotifications: vi.fn(async () => {}),
  repairRoutineWakeups: vi.fn(async () => {}),
}));

function barrier() {
  let open!: () => void;
  const waiting = new Promise<void>((resolve) => { open = resolve; });
  return { open, waiting };
}

function fixture(sandbox?: Parameters<typeof createWorkerLifecycle>[0]["sandbox"], auditRetentionDays?: number, listen?: DatabaseHandle["listen"], eventDeltaRetentionDays?: number) {
  const worker = { start: vi.fn(async () => {}), stop: vi.fn(async () => {}) };
  const outbox = { reconcile: vi.fn(async () => {}), start: vi.fn(), stop: vi.fn(async () => {}) };
  const messaging = { reconcile: vi.fn(async () => {}), stop: vi.fn() };
  const report = vi.fn();
  const deps = { db: {} as Db, workerId: "test-worker", worker, outbox, messaging, sandbox, auditRetentionDays, listen, eventDeltaRetentionDays, report };
  const lifecycle = createWorkerLifecycle(deps);
  return { lifecycle, worker, outbox, messaging, report };
}

afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });

test("audit retention is disabled for unset and empty settings", async () => {
  vi.useFakeTimers();
  expect(readAuditRetentionDays(undefined)).toBeUndefined();
  const { lifecycle } = fixture(undefined, readAuditRetentionDays(""));
  try {
    await lifecycle.start();
    expect(purgeExpiredMobileSignIns).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(purgeExpiredMobileSignIns).toHaveBeenCalledTimes(2);
    expect(purgeExpiredAuditEvents).not.toHaveBeenCalled();
  } finally {
    await lifecycle.stop();
  }
});

test("audit retention runs one batch per maintenance sweep and retries after a failure", async () => {
  vi.useFakeTimers();
  const cutoff = new Date("2026-01-01T00:00:00Z");
  vi.mocked(purgeExpiredAuditEvents)
    .mockRejectedValueOnce(new Error("Purge failed"))
    .mockResolvedValueOnce({ count: 3, cutoff });
  const { lifecycle } = fixture(undefined, readAuditRetentionDays("30"));
  const logs = captureLogs();
  try {
    await lifecycle.start();
    expect(purgeExpiredAuditEvents).toHaveBeenCalledExactlyOnceWith(expect.anything(), 30);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(purgeExpiredAuditEvents).toHaveBeenCalledTimes(2);
    expect(logs.events).toEqual([
      { event: "audit.retention_failed" },
      { event: "audit.retention_purged", count: 3, cutoff: cutoff.toISOString() },
    ]);
  } finally {
    logs.restore();
    await lifecycle.stop();
  }
});

test.each(["0", "-1", "1.5", "1e2", "36501", "invalid"])("audit retention refuses invalid days (%s)", (value) => {
  expect(() => readAuditRetentionDays(value)).toThrow("AUDIT_RETENTION_DAYS");
});

test.each([undefined, "", "30"])("delta compaction is opt-in (%s)", async (setting) => {
  vi.useFakeTimers();
  const days = readEventDeltaRetentionDays(setting);
  const { lifecycle } = fixture(undefined, undefined, undefined, days);
  try {
    await lifecycle.start();
    expect(compactExpiredTextDeltas).toHaveBeenCalledTimes(setting ? 1 : 0);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(compactExpiredTextDeltas).toHaveBeenCalledTimes(setting ? 2 : 0);
  } finally {
    await lifecycle.stop();
  }
});

test("shutdown during worker bootstrap waits for the host, then skips maintenance", async () => {
  vi.useFakeTimers();
  const { lifecycle, worker, outbox, messaging } = fixture();
  const ready = barrier();
  worker.start.mockImplementationOnce(() => ready.waiting);

  const start = lifecycle.start();
  const stop = lifecycle.stop();
  expect(lifecycle.stop()).toBe(stop);
  await vi.advanceTimersByTimeAsync(0);
  expect(worker.stop).not.toHaveBeenCalled();
  expect(heartbeatWorker).not.toHaveBeenCalled();
  ready.open();
  await Promise.all([start, stop]);

  expect(worker.start).toHaveBeenCalledOnce();
  expect(worker.stop).toHaveBeenCalledOnce();
  expect(messaging.reconcile).not.toHaveBeenCalled();
  expect(outbox.start).not.toHaveBeenCalled();
  expect(heartbeatWorker).toHaveBeenCalledExactlyOnceWith(expect.anything(), "test-worker", false);
});

test("the worker sweeps expired claims and suspends a clean desktop at the ten-minute deadline", async () => {
  const start = new Date("2026-11-26T07:00:00Z");
  vi.useFakeTimers({ now: start });
  const provider = new FakeSandboxProvider();
  const stop = vi.spyOn(provider, "stop");
  const orphan = { botId: "orphan", userId: "owner", generation: 1, providerRef: null, state: "booting", dirty: true };
  const warm = { botId: "warm", userId: "owner", generation: 2, providerRef: "running", state: "running", dirty: false };
  const rows = [orphan, warm];
  storage.claimIdleBotComputers.mockImplementation(async (_db, { now, idleBefore, owner }) => rows.filter((row) =>
    row === orphan ? now.getTime() >= start.getTime() + 60_000 : idleBefore >= start,
  ).map((row) => ({ row, owner, fence: 2 })));
  storage.beginBotComputerStop.mockImplementation(async (_db, { reason }) => ({ status: "stop", reason }));
  storage.releaseBotComputer.mockImplementation(async (_db, { botId }) => {
    rows.splice(rows.findIndex((row) => row.botId === botId), 1);
    return true;
  });
  const sandbox = createSandboxLifecycle({ db: {} as Db, provider, deployment: "test", egressCeiling: new Set() });
  const { lifecycle } = fixture(sandbox);
  await lifecycle.start();
  try {
    await vi.advanceTimersByTimeAsync(59_999);
    expect(stop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(stop).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ botId: "orphan" }),
      expect.objectContaining({ revoke: true }), expect.any(AbortSignal));
    await vi.advanceTimersByTimeAsync(SANDBOX_IDLE_MS - 60_001);
    expect(stop).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(stop).toHaveBeenLastCalledWith(expect.objectContaining({ botId: "warm" }),
      expect.objectContaining({ activity: "idle", graceful: true }), expect.any(AbortSignal));
    expect(storage.releaseBotComputer).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ suspended: true }));
  } finally {
    await lifecycle.stop();
  }
});

test("shutdown drains in-flight publication even when it rejects and clears its timers", async () => {
  vi.useFakeTimers();
  const { lifecycle, outbox, messaging, worker, report } = fixture();
  const entered = barrier();
  const release = barrier();
  await lifecycle.start();
  outbox.reconcile.mockImplementationOnce(async () => {
    entered.open();
    await release.waiting;
    throw new Error("Publication unavailable");
  });
  await vi.advanceTimersByTimeAsync(1000);
  await entered.waiting;

  const stop = lifecycle.stop();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(outbox.reconcile).toHaveBeenCalledTimes(2);
  expect(worker.stop).not.toHaveBeenCalled();
  release.open();
  await stop;

  expect(report).toHaveBeenCalled();
  expect(heartbeatWorker).toHaveBeenLastCalledWith(expect.anything(), "test-worker", false);
  expect(outbox.stop).toHaveBeenCalledOnce();
  expect(messaging.stop).toHaveBeenCalledOnce();
  expect(worker.stop).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

test("worker readiness renews every five seconds even while publication is blocked", async () => {
  vi.useFakeTimers();
  const { lifecycle, messaging } = fixture();
  const release = barrier();
  await lifecycle.start();
  messaging.reconcile.mockImplementationOnce(() => release.waiting);
  try {
    await vi.advanceTimersByTimeAsync(4_999);
    expect(messaging.reconcile).toHaveBeenCalledTimes(2);
    expect(heartbeatWorker).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5_001);
    expect(messaging.reconcile).toHaveBeenCalledTimes(2);
    expect(heartbeatWorker).toHaveBeenCalledTimes(3);
    expect(heartbeatWorker).toHaveBeenLastCalledWith(expect.anything(), "test-worker", true);
  } finally {
    release.open();
    await lifecycle.stop();
  }
  expect(heartbeatWorker).toHaveBeenLastCalledWith(expect.anything(), "test-worker", false);
});

test("routine notifications check immediately on a wakeup and periodically for missed wakeups", async () => {
  vi.useFakeTimers();
  let notify!: (payload: string) => void;
  const unlisten = vi.fn(async () => {});
  const listen: DatabaseHandle["listen"] = async (_channel, callback) => {
    notify = callback;
    return { unlisten };
  };
  const { lifecycle } = fixture(undefined, undefined, listen);
  try {
    await lifecycle.start();
    expect(reconcileRoutineNotifications).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(29_999);
    expect(reconcileRoutineNotifications).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(reconcileRoutineNotifications).toHaveBeenCalledTimes(2);
    const publishing = barrier();
    vi.mocked(reconcileRoutineNotifications).mockImplementationOnce(() => publishing.waiting);
    notify("");
    await vi.advanceTimersByTimeAsync(0);
    expect(reconcileRoutineNotifications).toHaveBeenCalledTimes(3);
    notify("");
    expect(reconcileRoutineNotifications).toHaveBeenCalledTimes(3);
    publishing.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(reconcileRoutineNotifications).toHaveBeenCalledTimes(4);
  } finally {
    await lifecycle.stop();
  }
  expect(unlisten).toHaveBeenCalledOnce();
});

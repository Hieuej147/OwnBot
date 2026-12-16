import { afterEach, expect, test, vi } from "vitest";
import type { JobPublisher, ReconciliationLeadership } from "@ownbot/adapter-kit";
import { publishJobOutboxBatch, type DatabaseHandle, type Db } from "@ownbot/db";
import { createJobReconciler } from "./background-jobs.ts";

vi.mock("@ownbot/db", () => ({
  JOB_OUTBOX_CHANNEL: "ownbot_job_outbox",
  publishJobOutboxBatch: vi.fn(async () => ({ count: 0, cursor: null })),
}));

const db = {} as Db;
const batches = vi.mocked(publishJobOutboxBatch);

function fixture(listen?: DatabaseHandle["listen"]) {
  const publisher: JobPublisher = { enqueue: vi.fn(), cancel: vi.fn(), close: vi.fn() };
  const leadership: ReconciliationLeadership = { tryAcquire: vi.fn(async () => true), release: vi.fn(async () => {}) };
  return createJobReconciler({ db, publisher, leadership, listen });
}

afterEach(() => {
  vi.useRealTimers();
  batches.mockReset().mockResolvedValue({ count: 0, cursor: null });
});

test("committed wakeups publish pending revisions and a periodic pass repairs missing queue rows", async () => {
  vi.useFakeTimers();
  let notify!: (payload: string) => void;
  const unlisten = vi.fn(async () => {});
  const reconciler = fixture(async (channel, callback) => {
    expect(channel).toBe("ownbot_job_outbox");
    notify = callback;
    return { unlisten } as Awaited<ReturnType<DatabaseHandle["listen"]>>;
  });
  try {
    await reconciler.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(batches).toHaveBeenCalledTimes(1);
    notify("");
    await vi.advanceTimersByTimeAsync(0);
    expect(batches).toHaveBeenLastCalledWith(db, expect.objectContaining({ pendingOnly: true }));
    await vi.advanceTimersByTimeAsync(4_999);
    expect(batches).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(batches).toHaveBeenCalledTimes(3);
    expect(batches).toHaveBeenLastCalledWith(db, expect.objectContaining({ pendingOnly: false }));
  } finally {
    await reconciler.stop();
  }
  expect(unlisten).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

test("a failed subscription falls back to publishing pending revisions every second", async () => {
  vi.useFakeTimers();
  const reconciler = fixture(async () => { throw new Error("Unavailable"); });
  try {
    await reconciler.start();
    await vi.advanceTimersByTimeAsync(999);
    expect(batches).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(batches).toHaveBeenCalledTimes(2);
    expect(batches).toHaveBeenLastCalledWith(db, expect.objectContaining({ pendingOnly: true }));
  } finally {
    await reconciler.stop();
  }
});

test("a wakeup during a publication schedules another pending pass", async () => {
  vi.useFakeTimers();
  let notify!: (payload: string) => void;
  let finish!: () => void;
  const blocked = new Promise<void>((resolve) => { finish = resolve; });
  batches.mockImplementationOnce(async () => {
    await blocked;
    return { count: 0, cursor: null };
  });
  const reconciler = fixture(async (_channel, callback) => {
    notify = callback;
    return { unlisten: async () => {} } as Awaited<ReturnType<DatabaseHandle["listen"]>>;
  });
  try {
    await reconciler.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(batches).toHaveBeenCalledTimes(1);
    notify("");
    notify("");
    expect(batches).toHaveBeenCalledTimes(1);
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(batches).toHaveBeenCalledTimes(2);
    expect(batches).toHaveBeenLastCalledWith(db, expect.objectContaining({ pendingOnly: true }));
  } finally {
    finish();
    await reconciler.stop();
  }
});

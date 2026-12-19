import { EventType, type BaseEvent } from "@ag-ui/core";
import { PROVIDER_RETRY_EVENT } from "@ownbot/contracts";
import type { Db } from "@ownbot/db";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { RunEventPipeline } from "./event-pipeline.ts";
import { RunRegistry } from "./run-registry.ts";
import { acquireComputerSession, waitForComputerResource } from "../sandbox/session-admission.ts";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function startRun() {
  const runs = new RunRegistry({ db: {} as Db, maxDurationMs: 5_000, idleTimeoutMs: 1_000 });
  const pipeline = new RunEventPipeline({
    config: { checkpointMs: 0, batchMaxBytes: 65_536, batchMaxFrames: 512 },
    writeBatch: async () => ({ lastSeq: 1 }),
    onHalt: () => { throw new Error("Unexpected pipeline halt"); },
  });
  let signal!: AbortSignal;
  const done = runs.start({
    threadId: "thread", runId: "run", userId: "user",
    play(abortSignal) {
      signal = abortSignal;
      return { pipeline, done: new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true })) };
    },
  });
  return { pipeline, signal, done, runs };
}

test("a provider retry keeps a run alive past the idle interval, then silence stops it", async () => {
  const { pipeline, signal, done } = startRun();
  await vi.advanceTimersByTimeAsync(750);
  await pipeline.emit({ type: EventType.CUSTOM, name: PROVIDER_RETRY_EVENT, value: { attempt: 1 } } as BaseEvent);
  await vi.advanceTimersByTimeAsync(750);
  expect(signal.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(250);
  expect(signal.reason).toBe("idle_timeout");
  await done;
  expect(vi.getTimerCount()).toBe(0);
});

test("provider retries cannot extend the total run limit", async () => {
  const { pipeline, signal, done } = startRun();
  for (let attempt = 1; attempt <= 6; attempt++) {
    await vi.advanceTimersByTimeAsync(750);
    await pipeline.emit({ type: EventType.CUSTOM, name: PROVIDER_RETRY_EVENT, value: { attempt } } as BaseEvent);
  }
  expect(signal.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(500);
  expect(signal.reason).toBe("timeout");
  await done;
});

test("waiting for approval suspends idle until the person responds", async () => {
  const { pipeline, signal, done } = startRun();
  const answered = pipeline.waitForPerson();
  await pipeline.emit({ type: EventType.CUSTOM, name: "ownbot.cli.approval", value: {} } as BaseEvent);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(signal.aborted).toBe(false);
  answered();
  await vi.advanceTimersByTimeAsync(999);
  expect(signal.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(signal.reason).toBe("idle_timeout");
  await done;
});

test("the total time limit still applies while waiting for a person", async () => {
  const { pipeline, signal, done } = startRun();
  const answered = pipeline.waitForPerson();
  await vi.advanceTimersByTimeAsync(4_999);
  expect(signal.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(signal.reason).toBe("timeout");
  await done;
  answered();
  expect(vi.getTimerCount()).toBe(0);
});

test("ending an interaction without an event preserves the previous idle budget", async () => {
  const { pipeline, signal, done } = startRun();
  await vi.advanceTimersByTimeAsync(750);
  const answered = pipeline.waitForPerson();
  await vi.advanceTimersByTimeAsync(1_000);
  answered();
  await vi.advanceTimersByTimeAsync(249);
  expect(signal.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(signal.reason).toBe("idle_timeout");
  await done;
});

test.each(["session", "resource"] as const)("a background %s wait suspends idle and Stop still interrupts it", async (kind) => {
  const { pipeline, signal, done, runs } = startRun();
  let resumeIdle: (() => void) | undefined;
  const result = kind === "resource"
    ? waitForComputerResource(async () => ({ kind: "in_use", title: null }), signal, performance.now() + 60_000, () => pipeline.suspendIdle())
    : acquireComputerSession({
      userId: "user", botId: "bot", id: "session", signal, lane: "background",
      cliLimit: 3, providerKind: "fake", leaseMs: 30_000,
    }, async () => "busy", () => new Date(), undefined, (waiting) => {
      if (waiting) resumeIdle = pipeline.suspendIdle();
      else resumeIdle?.();
    });
  const stopped = expect(result).rejects.toBe("stop");
  await vi.advanceTimersByTimeAsync(2_000);
  expect(signal.aborted).toBe(false);
  expect(runs.stop({ threadId: "thread", runId: "run", reason: "stop" })).toBe("stopping");
  await stopped;
  await done;
});

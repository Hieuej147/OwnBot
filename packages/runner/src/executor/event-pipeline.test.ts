import type { BaseEvent } from "@ag-ui/core";
import type { RichUiPreview } from "@ownbot/contracts";
import type { Frame } from "@ownbot/core";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { toWireEvent } from "../agui/event-log.ts";
import { richUiPreviewFrame } from "./rich-ui-preview.ts";
import {
  type EventPipelineConfig,
  type PipelineHalt,
  RunEventPipeline,
  type StoredRow,
  sanitizeStreamed,
} from "./event-pipeline.ts";

const content = (delta: string, messageId = "a1") => ({ type: "TEXT_MESSAGE_CONTENT", messageId, delta }) as BaseEvent;
const end = (messageId = "a1") => ({ type: "TEXT_MESSAGE_END", messageId }) as BaseEvent;

/** A deferred promise, to hold a write open. */
function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** A pipeline with a recording sink and batch writer; `log` interleaves sends and writes. */
function setup(config: Partial<EventPipelineConfig> = {}) {
  const log: string[] = [];
  const sent: BaseEvent[] = [];
  const batches: Frame[][] = [];
  const halts: PipelineHalt[] = [];
  const writer: { next: () => Promise<"written" | "fenced"> } = { next: async () => "written" };
  let seq = 0;
  const pipeline = new RunEventPipeline({
    config: { checkpointMs: 2000, batchMaxBytes: 64 * 1024, batchMaxFrames: 512, ...config },
    writeBatch: async (frames) => {
      batches.push(frames);
      log.push(`write ${frames.length}`);
      if ((await writer.next()) === "fenced") return "fenced";
      seq += frames.length;
      return { lastSeq: seq };
    },
    onHalt: (halt) => {
      halts.push(halt);
    },
  });
  pipeline.attach((frame) => {
    sent.push(frame);
    log.push(`send ${frame.type}${"delta" in frame ? ` ${String(frame.delta)}` : ""}`);
  });
  /** A boundary write that stores the pending frames then `own`, as a repository would. */
  const boundary = (own: BaseEvent[], seen: Frame[][] = []) => async (pending: Frame[]) => {
    seen.push(pending);
    log.push(`commit ${pending.length}+${own.length}`);
    return [...pending, ...own].map((frame) => ({ seq: ++seq, type: frame.type, payload: frame }));
  };
  return { pipeline, log, sent, batches, halts, writer, boundary };
}

describe("RunEventPipeline", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test("rich UI previews are immediate, replay only the latest, and never reach a writer", async () => {
    const { pipeline, sent, boundary } = setup();
    const state = (progressTokens: number): RichUiPreview => ({ surfaceId: "surface", runId: "run", status: "building", tool: "ui_show", progressTokens });
    const frame = (progressTokens: number) => richUiPreviewFrame(state(progressTokens));
    pipeline.preview(state(20));
    pipeline.preview(state(40));
    expect(sent).toEqual([frame(20), frame(40)]);
    expect(pipeline.attach(() => {}).tail).toEqual([frame(40)]);
    const seen: Frame[][] = [];
    await pipeline.commit(boundary([end()], seen));
    expect(seen).toEqual([[]]);
    pipeline.close();
    expect(sent.at(-1)).toMatchObject({ messageId: "surface", patch: [{ value: { status: "removed" } }] });
    expect(pipeline.attach(() => {}).tail).toEqual([]);
  });

  test.each(["committed", "failed"] as const)("tool result and rich UI publish together when their boundary is %s", async (outcome) => {
    const { pipeline, sent, boundary } = setup();
    const entered = deferred();
    const release = deferred();
    const result = { type: "TOOL_CALL_RESULT", messageId: "result", toolCallId: "call", content: "ok", role: "tool" } as BaseEvent;
    // Boundary data can exceed the 64 KiB checkpoint threshold for pending deltas.
    const surface = { type: "ACTIVITY_SNAPSHOT", activityType: "a2ui-surface", messageId: "surface", replace: true,
      content: { data: "x".repeat(128 * 1024) } } as BaseEvent;
    const writing = pipeline.commit(async (pending) => {
      entered.resolve();
      await release.promise;
      if (outcome === "failed") throw new Error("Boundary write failed");
      return boundary([result, surface])(pending);
    });
    await entered.promise;
    expect(sent).toEqual([]);
    release.resolve();
    if (outcome === "failed") {
      await expect(writing).rejects.toThrow("Boundary write failed");
      expect(sent).toEqual([]);
    } else {
      await expect(writing).resolves.toBe("written");
      expect(sent).toEqual([result, surface]);
    }
  });

  test("deltas are sent at once and written later; the boundary takes them coalesced, then is sent", async () => {
    const { pipeline, log, sent, boundary } = setup();
    await pipeline.emit(content("Xin "));
    await pipeline.emit(content("chào"));
    expect(log).toEqual(["send TEXT_MESSAGE_CONTENT Xin ", "send TEXT_MESSAGE_CONTENT chào"]);

    const seen: Frame[][] = [];
    await pipeline.commit(boundary([end(), { type: "RUN_FINISHED" } as BaseEvent], seen));

    expect(seen).toEqual([[content("Xin chào")]]);
    expect(log.slice(2)).toEqual(["commit 1+2", "send TEXT_MESSAGE_END", "send RUN_FINISHED"]);
    expect(sent.map((frame) => frame.type)).toEqual([
      "TEXT_MESSAGE_CONTENT",
      "TEXT_MESSAGE_CONTENT",
      "TEXT_MESSAGE_END",
      "RUN_FINISHED",
    ]);
  });

  test("the checkpoint runs from the first unwritten frame and does not hold back sends", async () => {
    const { pipeline, log, batches } = setup({ checkpointMs: 2000 });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(batches).toHaveLength(0); // no timer while nothing waits

    await pipeline.emit(content("a"));
    await vi.advanceTimersByTimeAsync(1500);
    await pipeline.emit(content("b"));
    await vi.advanceTimersByTimeAsync(499);
    expect(batches).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(batches).toEqual([[content("ab")]]);

    await pipeline.emit(content("c"));
    expect(log.at(-1)).toBe("send TEXT_MESSAGE_CONTENT c");
    await vi.advanceTimersByTimeAsync(2000);
    expect(batches).toEqual([[content("ab")], [content("c")]]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(batches).toHaveLength(2);
  });

  test("a checkpoint of 0 writes only with the boundary", async () => {
    const { pipeline, batches, boundary } = setup({ checkpointMs: 0 });
    await pipeline.emit(content("a"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(batches).toHaveLength(0);
    const seen: Frame[][] = [];
    await pipeline.commit(boundary([], seen));
    expect(seen).toEqual([[content("a")]]);
  });

  test("a boundary waits for the checkpoint write in flight; frames sent meanwhile go with the boundary", async () => {
    const { pipeline, log, writer, boundary } = setup({ checkpointMs: 100 });
    const held = deferred<"written">();
    writer.next = () => held.promise;
    await pipeline.emit(content("a"));
    await vi.advanceTimersByTimeAsync(100); // checkpoint write starts and hangs
    await pipeline.emit(content("b")); // still sent at once
    const seen: Frame[][] = [];
    const committing = pipeline.commit(boundary([end()], seen));
    await vi.advanceTimersByTimeAsync(0);
    expect(log).toEqual(["send TEXT_MESSAGE_CONTENT a", "write 1", "send TEXT_MESSAGE_CONTENT b"]);

    held.resolve("written");
    await committing;
    expect(seen).toEqual([[content("b")]]);
    expect(log.slice(3)).toEqual(["commit 1+1", "send TEXT_MESSAGE_END"]);
  });

  test("caps: a full batch is written at once; a second full batch waits for that write (backpressure)", async () => {
    const { pipeline, batches, writer } = setup({ checkpointMs: 0, batchMaxFrames: 2 });
    const held = deferred<"written">();
    writer.next = () => held.promise;

    await pipeline.emit(content("1"));
    await pipeline.emit(content("2")); // full: written without waiting
    expect(batches).toEqual([[content("12")]]);
    await pipeline.emit(content("3"));
    let resolved = false;
    const fourth = pipeline.emit(content("4")).then(() => {
      resolved = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(resolved).toBe(false); // the producer waits

    writer.next = async () => "written";
    held.resolve("written");
    await fourth;
    expect(batches).toEqual([[content("12")], [content("34")]]);
  });

  test("the byte cap counts UTF-8 bytes", async () => {
    const { pipeline, batches } = setup({ checkpointMs: 0, batchMaxBytes: 200 });
    await pipeline.emit(content("😀".repeat(20))); // ~80 bytes of text alone, plus the frame
    expect(batches).toHaveLength(0);
    await pipeline.emit(content("😀".repeat(20)));
    expect(batches).toHaveLength(1);
  });

  test("a failed checkpoint write halts once and keeps its frames for the terminal", async () => {
    const { pipeline, halts, writer, boundary } = setup({ checkpointMs: 100 });
    writer.next = async () => {
      throw new Error("database down");
    };
    await pipeline.emit(content("a"));
    await vi.advanceTimersByTimeAsync(100);
    expect(halts).toEqual([{ reason: "error", error: new Error("database down") }]);
    expect(pipeline.halted).toEqual(halts[0]);

    await pipeline.emit(content("dropped"));
    const seen: Frame[][] = [];
    await pipeline.commit(boundary([{ type: "RUN_ERROR" } as BaseEvent], seen));
    expect(seen).toEqual([[content("a")]]);
    expect(halts).toHaveLength(1);
  });

  test("a fenced checkpoint halts and drops its batch", async () => {
    const { pipeline, halts, writer, boundary } = setup({ checkpointMs: 100 });
    writer.next = async () => "fenced";
    await pipeline.emit(content("a"));
    await vi.advanceTimersByTimeAsync(100);
    expect(halts).toEqual([{ reason: "fenced" }]);
    const seen: Frame[][] = [];
    await pipeline.commit(boundary([], seen));
    expect(seen).toEqual([[]]);
  });

  test("a failed boundary write keeps the pending frames for the next try; dropPending leaves them out", async () => {
    const { pipeline, sent } = setup();
    await pipeline.emit(content("a"));
    const seen: Frame[][] = [];
    await expect(
      pipeline.commit(async (pending) => {
        seen.push(pending);
        throw new Error("write failed");
      }),
    ).rejects.toThrow("write failed");
    await expect(
      pipeline.commit(async (pending) => {
        seen.push(pending);
        throw new Error("write failed again");
      }),
    ).rejects.toThrow("write failed again");
    await pipeline.commit(
      async (pending) => {
        seen.push(pending);
        return [{ seq: 1, type: "RUN_ERROR", payload: { type: "RUN_ERROR", message: "x", code: "internal" } }];
      },
      { dropPending: true },
    );
    expect(seen).toEqual([[content("a")], [content("a")], []]);
    expect(sent.map((frame) => frame.type)).toEqual(["TEXT_MESSAGE_CONTENT", "RUN_ERROR"]);
  });

  test("a fenced boundary sends nothing", async () => {
    const { pipeline, sent } = setup();
    expect(await pipeline.commit(async () => "fenced")).toBe("fenced");
    expect(sent).toEqual([]);
  });

  test("after close, frames are dropped and no checkpoint is armed", async () => {
    const { pipeline, sent, batches } = setup({ checkpointMs: 100 });
    pipeline.close();
    await pipeline.emit(content("late"));
    await vi.advanceTimersByTimeAsync(1000);
    expect(sent).toEqual([]);
    expect(batches).toEqual([]);
  });

  test("stored rows go out as toWireEvent reads them: ownbot rows are not sent", async () => {
    const { pipeline, sent } = setup();
    await pipeline.commit(async () => [
      { seq: 1, type: "TEXT_MESSAGE_START", payload: { type: "TEXT_MESSAGE_START", messageId: "a1", role: "assistant" } },
      { seq: 2, type: "ownbot.message.linked", payload: { type: "ownbot.message.linked", messageId: "a1", parentId: null } },
    ]);
    expect(sent).toEqual([{ type: "TEXT_MESSAGE_START", messageId: "a1", role: "assistant" }]);
  });
});

describe("RunEventPipeline.attach", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test("a listener attached mid-run gets the last written seq, the frames not written yet, then live frames", async () => {
    const { pipeline, writer, boundary } = setup({ checkpointMs: 100 });
    await pipeline.commit(boundary([{ type: "RUN_STARTED" } as BaseEvent])); // seq 1
    const held = deferred<"written">();
    writer.next = () => held.promise;
    await pipeline.emit(content("a"));
    await vi.advanceTimersByTimeAsync(100); // the batch with "a" is being written
    await pipeline.emit(content("b")); // pending

    const live: BaseEvent[] = [];
    const attached = pipeline.attach((frame) => live.push(frame));
    expect(attached.lastSeq).toBe(1);
    expect(attached.tail).toEqual([content("a"), content("b")]);

    held.resolve("written");
    await vi.advanceTimersByTimeAsync(0);
    expect(pipeline.attach(() => {}).tail).toEqual([content("b")]); // "a" is stored now (seq 2)
    expect(pipeline.attach(() => {}).lastSeq).toBe(2);

    await pipeline.emit(content("c"));
    attached.detach();
    await pipeline.emit(content("d"));
    expect(live).toEqual([content("c")]);
  });

  test("a boundary's own rows reach listeners attached while it is written; its batch is in the tail", async () => {
    const { pipeline, boundary } = setup({ checkpointMs: 0 });
    await pipeline.emit(content("a"));
    const gate = deferred();
    const write = boundary([end()]);
    const committing = pipeline.commit(async (pending) => {
      await gate.promise;
      return write(pending);
    });
    await vi.advanceTimersByTimeAsync(0);
    const live: BaseEvent[] = [];
    const attached = pipeline.attach((frame) => live.push(frame));
    expect(attached).toMatchObject({ lastSeq: 0, tail: [content("a")] });
    gate.resolve();
    await committing;
    expect(live).toEqual([end()]);
    expect(pipeline.attach(() => {})).toMatchObject({ lastSeq: 2, tail: [] });
  });

  test("a batch queued behind a failed write is restored after it: send order is kept", async () => {
    const { pipeline, writer, boundary } = setup({ checkpointMs: 100, batchMaxFrames: 2 });
    const first = deferred<"written">();
    writer.next = () => first.promise;
    await pipeline.emit(content("1"));
    await pipeline.emit(content("2")); // full: B1 is written and hangs
    await pipeline.emit(content("3"));
    await vi.advanceTimersByTimeAsync(100); // checkpoint: B2 queued behind B1
    await pipeline.emit(content("4"));
    first.reject(new Error("database down"));
    await vi.advanceTimersByTimeAsync(0);
    expect(pipeline.halted).toMatchObject({ reason: "error" });
    expect(pipeline.attach(() => {}).tail).toEqual(["1", "2", "3", "4"].map((delta) => content(delta)));

    const seen: Frame[][] = [];
    await pipeline.commit(boundary([{ type: "RUN_ERROR" } as BaseEvent], seen));
    expect(seen).toEqual([[content("1234")]]);
  });

  test("while a failed write is restored and a later batch is still queued, the tail keeps send order", async () => {
    const first = deferred<{ lastSeq: number }>();
    let tailAtHalt: BaseEvent[] = [];
    const pipeline: RunEventPipeline = new RunEventPipeline({
      config: { checkpointMs: 100, batchMaxBytes: 64 * 1024, batchMaxFrames: 2 },
      writeBatch: () => first.promise,
      // Runs inside the failed write of B1: B1 is back in pending, B2 is still queued behind it.
      onHalt: () => {
        tailAtHalt = pipeline.attach(() => {}).tail;
      },
    });
    await pipeline.emit(content("1"));
    await pipeline.emit(content("2")); // B1 written, hangs
    await pipeline.emit(content("3"));
    await vi.advanceTimersByTimeAsync(100); // B2 queued behind B1
    await pipeline.emit(content("4"));
    first.reject(new Error("database down"));
    await vi.advanceTimersByTimeAsync(0);
    expect(tailAtHalt).toEqual(["1", "2", "3", "4"].map((delta) => content(delta)));
  });
});

/** Frames folded the way a client reads them: the text of each message, and every other frame in order. */
function fold(frames: readonly BaseEvent[]): { text: Record<string, string>; others: string[] } {
  const text: Record<string, string> = {};
  const others: string[] = [];
  for (const frame of frames) {
    if (frame.type === "TEXT_MESSAGE_CONTENT") {
      const { messageId, delta } = frame as BaseEvent & { messageId: string; delta: string };
      text[messageId] = (text[messageId] ?? "") + delta;
    } else {
      others.push(JSON.stringify(frame));
    }
  }
  return { text, others };
}

type Op =
  | { kind: "delta"; message: number; text: string }
  | { kind: "other"; value: number }
  | { kind: "boundary" }
  | { kind: "tick" };

const opArb: fc.Arbitrary<Op> = fc.oneof(
  { weight: 6, arbitrary: fc.record({ kind: fc.constant("delta" as const), message: fc.nat(1), text: fc.string({ minLength: 1, maxLength: 3 }) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("other" as const), value: fc.nat(9) }) },
  { weight: 2, arbitrary: fc.constant({ kind: "boundary" as const }) },
  { weight: 2, arbitrary: fc.constant({ kind: "tick" as const }) },
);

describe("RunEventPipeline.attach (property)", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test("a listener attached at any point sees the run with no gap and no duplicate, against flushes, boundaries and failed writes", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(opArb, { minLength: 1, maxLength: 30 }),
        fc.record({
          checkpointMs: fc.constantFrom(0, 5),
          batchMaxFrames: fc.integer({ min: 1, max: 4 }),
          batchMaxBytes: fc.constantFrom(80, 64 * 1024),
        }),
        fc.integer({ min: 1, max: 4 }),
        fc.array(fc.boolean(), { maxLength: 12 }).map((flags) => flags.map((flag, index) => flag && index % 2 === 1)),
        async (s, ops, config, attachers, failures) => {
          // The run's rows as the database holds them; a write is committed, then returns later.
          const rows: StoredRow[] = [];
          const store = (frames: readonly Frame[]): number => {
            for (const frame of frames) rows.push({ seq: rows.length + 1, type: frame.type, payload: frame });
            return rows.length;
          };
          /** One write: may fail before committing; commits, then its result reaches the pipeline later. */
          const write = async (frames: readonly Frame[]): Promise<number> => {
            await s.schedule(Promise.resolve(), "commit");
            if (failures.shift()) throw new Error("write failed");
            const seq = store(frames);
            await s.schedule(Promise.resolve(), "return");
            return seq;
          };

          let halted = false;
          const pipeline = new RunEventPipeline({
            config,
            writeBatch: async (frames) => ({ lastSeq: await write(frames) }),
            onHalt: () => {
              halted = true;
            },
          });
          const reference: BaseEvent[] = [];
          pipeline.attach((frame) => reference.push(frame));

          const views: Array<Promise<BaseEvent[]>> = [];
          const attach = (): void => {
            const live: BaseEvent[] = [];
            const { lastSeq, tail } = pipeline.attach((frame) => live.push(frame));
            views.push(
              (async () => {
                await s.schedule(Promise.resolve(), "read");
                const stored = rows.filter((row) => row.seq <= lastSeq).flatMap((row) => toWireEvent(row) ?? []);
                // Read once the run is over, so `live` is complete.
                await done;
                return [...stored, ...tail, ...live];
              })(),
            );
          };
          for (let index = 0; index < attachers; index += 1) void s.schedule(Promise.resolve(), "attach").then(attach);

          /** A boundary write; a failed one is tried again, as the executor's terminal is. */
          const commit = async (own: BaseEvent): Promise<void> => {
            for (;;) {
              try {
                await pipeline.commit(async (pending) => {
                  const last = await write([...pending, own as Frame]);
                  return rows.slice(last - pending.length - 1, last);
                });
                return;
              } catch {
                // kept pending; try again
              }
            }
          };

          let boundaries = 0;
          const done = (async () => {
            await commit({ type: "RUN_STARTED" } as BaseEvent);
            for (const op of ops) {
              if (halted) break;
              switch (op.kind) {
                case "delta":
                  await pipeline.emit(content(op.text, `m${op.message}`));
                  break;
                case "other":
                  await pipeline.emit({ type: "CUSTOM", name: "n", value: op.value } as BaseEvent);
                  break;
                case "boundary":
                  boundaries += 1;
                  await commit({ type: "TEXT_MESSAGE_START", messageId: `b${boundaries}`, role: "assistant" } as BaseEvent);
                  break;
                case "tick":
                  vi.advanceTimersByTime(config.checkpointMs);
                  break;
              }
            }
            await commit({ type: "RUN_FINISHED" } as BaseEvent);
            pipeline.close();
          })();

          let over = false;
          void done.finally(() => {
            over = true;
          });
          while (!over || s.count() > 0) {
            if (s.count() > 0) await s.waitNext(1);
            else await new Promise((resolve) => setImmediate(resolve));
          }
          await done;

          const expected = fold(reference);
          expect(fold(rows.flatMap((row) => toWireEvent(row) ?? []))).toEqual(expected);
          for (const view of await Promise.all(views)) expect(fold(view)).toEqual(expected);
        },
      ),
      { numRuns: 300 },
    );
  });
});

describe("sanitizeStreamed", () => {
  test("replaces U+0000 in every string of a frame sent before it is stored, keys and nested values included", () => {
    expect(sanitizeStreamed(content("a\u0000b\u0000"))).toEqual(content("a�b�"));
    expect(
      sanitizeStreamed({
        type: "STATE_DELTA",
        delta: [{ op: "add", path: "/k\u0000", value: { "x\u0000": ["\u0000"] } }],
      } as BaseEvent),
    ).toEqual({ type: "STATE_DELTA", delta: [{ op: "add", path: "/k�", value: { "x�": ["�"] } }] });
  });

  test("boundary frames and clean frames are returned as they are", () => {
    const start = { type: "TEXT_MESSAGE_START", messageId: "a\u0000" } as BaseEvent;
    expect(sanitizeStreamed(start)).toBe(start);
    const clean = content("Xin chào 😀");
    expect(sanitizeStreamed(clean)).toEqual(clean);
  });
});

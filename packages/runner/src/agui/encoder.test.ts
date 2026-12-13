import { EventType, type BaseEvent } from "@ag-ui/core";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { encodeSseStream, sseResponse } from "./encoder.ts";
import { storedWireEvent } from "./event-log.ts";

const started = { type: EventType.RUN_STARTED, threadId: "t", runId: "r" } as BaseEvent;
const ended = { type: EventType.RUN_FINISHED, threadId: "t", runId: "r" } as BaseEvent;

/** Once sseResponse made the response, a failing source cannot change status or body. */
describe("sseResponse when the source fails", () => {
  test("before the first frame: 200 with SSE headers and an empty body", async () => {
    async function* source(): AsyncGenerator<BaseEvent> {
      throw new Error("source failed");
    }
    const response = sseResponse(source());
    expect(response.status).toBe(200);
    expect(Object.fromEntries(response.headers)).toEqual({
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    expect(await response.text()).toBe("");
  });

  test("after a frame: the frames already sent, then the stream ends with nothing added", async () => {
    async function* source(): AsyncGenerator<BaseEvent> {
      yield started;
      throw new Error("source failed");
    }
    const response = sseResponse(source());
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(`data: ${JSON.stringify(started)}\n\n`);
  });
});

describe("SSE keepalive", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const decoder = new TextDecoder();
  const quietMs = 15_000;

  function open() {
    const results: Array<{ resolve: (value: IteratorResult<BaseEvent>) => void; reject: (error: Error) => void }> = [];
    const iterator = {
      next: vi.fn(() => new Promise<IteratorResult<BaseEvent>>((resolve, reject) => { results.push({ resolve, reject }); })),
      return: vi.fn(async () => ({ done: true, value: undefined } as const)),
    };
    const onClose = vi.fn();
    const abort = new AbortController();
    const reader = encodeSseStream({ [Symbol.asyncIterator]: () => iterator }, onClose, abort.signal).getReader();
    return { results, iterator, reader, onClose, abort };
  }

  test("writes a comment every 15 quiet seconds and preserves stored frames and sequence IDs", async () => {
    const { results, iterator, reader, onClose } = open();
    const first = reader.read();
    await vi.advanceTimersByTimeAsync(0);
    results[0]!.resolve({ done: false, value: storedWireEvent({ seq: 4, type: started.type, payload: started })! });
    expect(decoder.decode((await first).value)).toBe(`id: 4\ndata: ${JSON.stringify(started)}\n\n`);

    const received = vi.fn();
    const quiet = reader.read().then(({ value }) => received(decoder.decode(value)));
    await vi.advanceTimersByTimeAsync(quietMs - 1);
    expect(received).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await quiet;
    expect(received).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^:[^\n]*\n\n$/));
    const secondComment = reader.read();
    await vi.advanceTimersByTimeAsync(quietMs);
    expect(decoder.decode((await secondComment).value)).toMatch(/^:[^\n]*\n\n$/);
    expect(iterator.next).toHaveBeenCalledTimes(2);

    const last = reader.read();
    results[1]!.resolve({ done: false, value: storedWireEvent({ seq: 5, type: ended.type, payload: ended })! });
    expect(decoder.decode((await last).value)).toBe(`id: 5\ndata: ${JSON.stringify(ended)}\n\n`);
    const eof = reader.read();
    await vi.advanceTimersByTimeAsync(0);
    results[2]!.resolve({ done: true, value: undefined });
    expect(await eof).toEqual({ done: true, value: undefined });
    expect(onClose).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  test("a slow reader collects no comments and pulls only one event at a time", async () => {
    const { results, iterator, reader } = open();
    await vi.advanceTimersByTimeAsync(quietMs * 4);
    expect(iterator.next).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    const first = reader.read();
    await vi.advanceTimersByTimeAsync(quietMs);
    expect(decoder.decode((await first).value)).toMatch(/^:[^\n]*\n\n$/);
    await vi.advanceTimersByTimeAsync(quietMs * 4);
    expect(vi.getTimerCount()).toBe(0);
    expect(iterator.next).toHaveBeenCalledOnce();
    results[0]!.resolve({ done: false, value: started });
    expect(decoder.decode((await reader.read()).value)).toBe(`data: ${JSON.stringify(started)}\n\n`);
    expect(iterator.next).toHaveBeenCalledOnce();
    await reader.cancel();
    expect(vi.getTimerCount()).toBe(0);
  });

  test.each(["cancel", "abort", "error"] as const)("clears the pending timer on %s", async (end) => {
    const { results, iterator, reader, onClose, abort } = open();
    const waiting = reader.read();
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);
    if (end === "error") results[0]!.reject(new Error("source failed"));
    else if (end === "abort") abort.abort();
    else await reader.cancel();

    expect(await waiting).toEqual({ done: true, value: undefined });
    expect(onClose).toHaveBeenCalledOnce();
    expect(iterator.return).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    if (end !== "error") results[0]!.resolve({ done: false, value: started });
    await vi.advanceTimersByTimeAsync(quietMs);
    expect(iterator.next).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
  });
});

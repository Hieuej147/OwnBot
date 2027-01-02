import { expect, test, vi } from "vitest";
import { createChangeFeed } from "./changes";
import type { HostRequest } from "./host";

const threadId = "00000000-0000-4000-8000-000000000001";
const streamHeaders = { "Content-Type": "text/event-stream" };

test("shares one connection and one minute timer across all subscribers", async () => {
  vi.useFakeTimers();
  const foreground = new AbortController();
  try {
    const cancelled = vi.fn();
    const body = new ReadableStream({
      start(stream) {
        const frames = `event: ready\r\ndata:\r\n\r\nevent: changed\ndata: {"topic":"bots"}\n\n` +
          `event: changed\ndata: invalid\n\nevent: changed\ndata: {"topic":"thread",\n` +
          `data: "id":"${threadId}"}\n\nevent: ping\ndata:\n\n`;
        stream.enqueue(new TextEncoder().encode(frames));
      }, cancel: cancelled,
    });
    const request = vi.fn<HostRequest>(async () => new Response(body, { headers: streamHeaders }));
    const feed = createChangeFeed(() => 0.5);
    const inbox = vi.fn();
    const chat = vi.fn();
    const detach = feed.subscribe(inbox);
    feed.subscribe(chat);
    feed.start(request, foreground.signal);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(request.mock.calls.map(([path]) => path)).toEqual(["/api/events"]);
    const events = [[{ topic: "ready" }], [{ topic: "bots" }], [{ topic: "thread", id: threadId }]];
    expect(inbox.mock.calls).toEqual(events);
    expect(chat.mock.calls).toEqual(events);
    detach();
    await vi.advanceTimersByTimeAsync(1);
    expect(chat).toHaveBeenLastCalledWith({ topic: "safety", connected: true });
    expect(inbox).toHaveBeenCalledTimes(3);
    foreground.abort();
    await vi.advanceTimersByTimeAsync(180_000);
    expect(chat).toHaveBeenCalledTimes(4);
    expect(request).toHaveBeenCalledOnce();
    expect(cancelled).toHaveBeenCalledOnce();
  } finally { foreground.abort(); vi.useRealTimers(); }
});

test("uses exponential backoff with jitter and cancels retries in the background", async () => {
  vi.useFakeTimers();
  const foreground = new AbortController();
  try {
    const request = vi.fn<HostRequest>(async () => { throw new Error("Offline"); });
    const feed = createChangeFeed(() => 1);
    feed.start(request, foreground.signal);
    await vi.advanceTimersByTimeAsync(1_249);
    expect(request).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(request).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2_499);
    expect(request).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(request).toHaveBeenCalledTimes(3);
    foreground.abort();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(request).toHaveBeenCalledTimes(3);
  } finally { foreground.abort(); vi.useRealTimers(); }
});

test("the safety tick reports an outage at the jittered interval", async () => {
  vi.useFakeTimers();
  const foreground = new AbortController();
  try {
    const request = vi.fn<HostRequest>(async () => { throw new Error("Offline"); });
    const feed = createChangeFeed(() => 1);
    const seen = vi.fn();
    feed.subscribe(seen);
    feed.start(request, foreground.signal);
    await vi.advanceTimersByTimeAsync(74_999);
    expect(seen).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(seen).toHaveBeenLastCalledWith({ topic: "safety", connected: false });
  } finally { foreground.abort(); vi.useRealTimers(); }
});

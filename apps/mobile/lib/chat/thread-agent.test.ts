/// <reference lib="es2024.promise" />

import type { AppendMessage, ExportedMessageRepository, ThreadMessage } from "@assistant-ui/react-native";
import { PROVIDER_RETRY_EVENT } from "@ownbot/contracts";
import { providerRetryLabel, subscribeProviderRetry, historyRepository, parseThreadHistoryResponse, requestStopRun } from "@ownbot/client-core";
import { describe, expect, test, vi } from "vitest";
import { createHostRequest, foregroundRequest, type HostRequest } from "../api/host";
import type { ScheduleFrame } from "./run-stream";
import { ThreadAgent } from "./thread-agent";
import { createRunTransport } from "./run-transport";
import { createLiveRunLog, type LiveRun } from "./live-run";

interface Controller {
  __internal_load(): Promise<unknown>;
  append(message: AppendMessage): Promise<void>;
  getMessages(): readonly ThreadMessage[];
  isRunning(): boolean;
  resume(config: { parentId: string | null }): Promise<void>;
  subscribe(listener: () => void): () => void;
}

// This is the pinned controller that backs useAgUiRuntime. Exercising the real repository
// updates avoids needing a renderer or replacing the stream with a finished response.
const { AgUiThreadController } = await import(new URL(
  "./runtime/AgUiThreadController.js", import.meta.resolve("@assistant-ui/react-ag-ui"),
).href) as { AgUiThreadController: new (options: {
  agent: ThreadAgent;
  showThinking: boolean;
  logger: object;
  history: { load: () => Promise<ExportedMessageRepository> };
}) => Controller };

const thread = { id: "00000000-0000-4000-8000-000000000001", botId: "00000000-0000-4000-8000-000000000002" };
const runId = "00000000-0000-4000-8000-000000000003";
const host = "https://ownbot.example";
const key = `obd_${"a".repeat(43)}`;
const user = { id: "stored-user", role: "user", content: "Stored question", parentId: null };
const storedReply = { id: "stored-reply", role: "assistant", content: "Stored reply", parentId: user.id };
const replyId = "live-reply";

function history(...messages: Record<string, unknown>[]) {
  return historyRepository(parseThreadHistoryResponse({
    messages: messages.map((message) => ({ ...message, reactions: [], createdAt: "2026-01-01T00:00:00.000Z" })),
    headId: messages.at(-1)?.id ?? null,
  }));
}

function runStream() {
  const cancelled = vi.fn();
  const drained = Promise.withResolvers<void>();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(value) { controller = value; },
    cancel: cancelled,
    pull() { drained.resolve(); },
  }, { highWaterMark: 0 });
  const response = new Response(body, { headers: { "content-type": "text/event-stream" } });
  const write = (...frames: object[]) => {
    const bytes = new TextEncoder().encode(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(""));
    // Split across UTF-8 bytes, JSON tokens, and SSE boundaries.
    for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
  };
  function writeAt(seq: number, frame: object) {
    controller.enqueue(new TextEncoder().encode(`id: ${seq}\ndata: ${JSON.stringify(frame)}\n\n`));
  }
  return { response, cancelled, drained: drained.promise, write, writeAt, close: () => controller.close() };
}

function replayPrefix(stream: ReturnType<typeof runStream>) {
  stream.write(
    { type: "RUN_STARTED", threadId: thread.id, runId },
    { type: "TEXT_MESSAGE_START", messageId: replyId, role: "assistant" },
    { type: "TEXT_MESSAGE_CONTENT", messageId: replyId, delta: "Chào " },
    { type: "TEXT_MESSAGE_CONTENT", messageId: replyId, delta: "🌱" },
  );
}

function frameGate() {
  const frame = Promise.withResolvers<() => void>();
  const schedule: ScheduleFrame = (flush) => {
    frame.resolve(flush);
    return () => undefined;
  };
  return { frame: frame.promise, schedule };
}

function waitForReply(controller: Controller, expected: string) {
  const received = Promise.withResolvers<void>();
  const unsubscribe = controller.subscribe(() => {
    const reply = controller.getMessages().find((message) => message.id === replyId);
    const text = reply?.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("");
    if (text === expected) { unsubscribe(); received.resolve(); }
  });
  return received.promise;
}

function controllerFor(agent: ThreadAgent, repository: ExportedMessageRepository) {
  return new AgUiThreadController({ agent, logger: {}, showThinking: false, history: { load: async () => repository } });
}

describe("the mobile chat runtime", () => {
  test("pauses the connection and resumes the same reply after its last applied sequence", async () => {
    const first = runStream();
    const next = runStream();
    const opened = Promise.withResolvers<void>();
    const foreground = new AbortController();
    const resumed = new AbortController();
    const request = vi.fn<HostRequest>().mockResolvedValueOnce(first.response)
      .mockImplementationOnce(async () => { opened.resolve(); return next.response; });
    const transport = createRunTransport(request, thread.id);
    transport.setForeground(foreground.signal);
    const gate = frameGate();
    const agent = new ThreadAgent(thread, (path, init) => foregroundRequest(request, transport.current()!)(path, init),
      () => runId, vi.fn(), gate.schedule, undefined, undefined, undefined, transport);
    agent.replay = { runId, startSeq: 17 };
    const controller = controllerFor(agent, history(user));
    await controller.__internal_load();
    const running = controller.resume({ parentId: user.id });
    try {
      const before = waitForReply(controller, "Part one");
      first.writeAt(17, { type: "RUN_STARTED", threadId: thread.id, runId });
      first.writeAt(18, { type: "TEXT_MESSAGE_START", messageId: replyId, role: "assistant" });
      first.writeAt(19, { type: "TEXT_MESSAGE_CONTENT", messageId: replyId, delta: "Part one" });
      (await gate.frame)();
      await before;
      foreground.abort();
      expect(first.cancelled).toHaveBeenCalledOnce();
      expect(request).toHaveBeenCalledOnce();
      expect(controller.isRunning()).toBe(true);

      transport.setForeground(resumed.signal);
      await opened.promise;
      const [path, init] = request.mock.calls[1]!;
      expect(path).toBe(`/api/threads/${thread.id}/events?runId=${runId}`);
      expect(new Headers(init?.headers).get("last-event-id")).toBe("19");
      const after = waitForReply(controller, "Part one and two");
      next.writeAt(19, { type: "TEXT_MESSAGE_CONTENT", messageId: replyId, delta: "Part one" });
      next.writeAt(20, { type: "TEXT_MESSAGE_CONTENT", messageId: replyId, delta: " and two" });
      next.writeAt(21, { type: "TEXT_MESSAGE_END", messageId: replyId });
      next.writeAt(22, { type: "RUN_FINISHED", threadId: thread.id, runId });
      next.close();
      await after;
      await running;
      expect(agent.completed).toBe(true);
    } finally {
      foreground.abort();
      resumed.abort();
      agent.abortRun();
      await running.catch(() => undefined);
    }
  });

  test("shows a batched reply in assistant-ui before EOF and keeps the stored rows stable", async () => {
    const stream = runStream();
    const gate = frameGate();
    const admitted = vi.fn();
    const transport = vi.fn<HostRequest>(async () => stream.response);
    const request = createHostRequest(host, key, transport);
    const agent = new ThreadAgent(thread, request, () => runId, admitted, gate.schedule);
    const controller = controllerFor(agent, history(user, storedReply));
    await controller.__internal_load();
    const stored = controller.getMessages().slice();
    expect(stored.map((message) => message.id)).toEqual([user.id, storedReply.id]);

    const sent = controller.append({ role: "user", content: [{ type: "text", text: "New question" }], attachments: [],
      parentId: storedReply.id, sourceId: null, runConfig: {}, createdAt: new Date(0), metadata: { custom: {} } });
    const received = waitForReply(controller, "Chào 🌱");
    replayPrefix(stream);
    await stream.drained;
    (await gate.frame)();
    await received;
    expect(controller.isRunning()).toBe(true);
    expect(controller.getMessages()[0]).toBe(stored[0]);
    expect(controller.getMessages()[1]).toBe(stored[1]);
    expect(admitted).toHaveBeenCalledWith(runId);
    const [url, init] = transport.mock.calls[0]!;
    expect(url).toBe(`${host}/api/agents/${thread.botId}/runs`);
    expect(init).toMatchObject({ method: "POST", redirect: "error", credentials: "omit" });
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${key}`);
    expect(JSON.parse(String(init?.body))).toMatchObject({ runId, threadId: thread.id });
    stream.write({ type: "TEXT_MESSAGE_END", messageId: replyId }, { type: "RUN_FINISHED", threadId: thread.id, runId });
    stream.close();
    await sent;
    expect(controller.isRunning()).toBe(false);
  });

  test("aborts the foreground replay and rebuilds the active reply by seq before stopping it", async () => {
    const startSeq = 17;
    const repository = history(user, storedReply, { id: "admitted", role: "user", content: "New question", parentId: storedReply.id });
    const stream = runStream();
    const reopenedStream = runStream();
    const transport = vi.fn<HostRequest>()
      .mockResolvedValueOnce(stream.response).mockResolvedValueOnce(reopenedStream.response)
      .mockResolvedValueOnce(Response.json({ status: "stopping" }));
    const request = createHostRequest(host, key, transport);
    const foreground = new AbortController();
    const gate = frameGate();
    const agent = new ThreadAgent(thread, foregroundRequest(request, foreground.signal), () => runId, vi.fn(), gate.schedule);
    agent.replay = { runId, startSeq };
    const controller = controllerFor(agent, repository);
    await controller.__internal_load();
    const previous = controller.resume({ parentId: "admitted" }).catch(() => undefined);
    const before = waitForReply(controller, "Chào 🌱");
    replayPrefix(stream);
    await stream.drained;
    (await gate.frame)();
    await before;
    foreground.abort();
    await agent.detachActiveRun();
    await previous;
    expect(stream.cancelled).toHaveBeenCalledOnce();
    expect(transport.mock.calls[0]![1]?.signal?.aborted).toBe(true);

    const reopenedGate = frameGate();
    const reopened = new ThreadAgent(thread, request, () => runId, vi.fn(), reopenedGate.schedule);
    reopened.replay = { runId, startSeq };
    const returned = controllerFor(reopened, repository);
    await returned.__internal_load();
    const resuming = returned.resume({ parentId: "admitted" }).catch(() => undefined);
    const after = waitForReply(returned, "Chào 🌱");
    replayPrefix(reopenedStream);
    await reopenedStream.drained;
    (await reopenedGate.frame)();
    await after;
    expect(returned.getMessages().map((message) => message.id)).toEqual([user.id, storedReply.id, "admitted", replyId]);
    expect(transport.mock.calls[1]![0]).toBe(`${host}/api/threads/${thread.id}/events?after=16&runId=${runId}`);
    await requestStopRun(thread.id, runId, request);
    expect(transport.mock.calls[2]![0]).toBe(`${host}/api/threads/${thread.id}/runs/${runId}/stop`);
    expect(transport.mock.calls[2]![1]?.method).toBe("POST");
    reopenedStream.write({ type: "TEXT_MESSAGE_END", messageId: replyId }, { type: "RUN_ERROR", code: "cancelled", message: "Stopped" });
    reopenedStream.close();
    await resuming;
    expect(returned.isRunning()).toBe(false);
  });

  test("reconnects from its cursor when the host closes the stream while the chat is on screen", async () => {
    const first = runStream();
    const next = runStream();
    const opened = Promise.withResolvers<void>();
    const foreground = new AbortController();
    const request = vi.fn<HostRequest>().mockResolvedValueOnce(first.response)
      .mockImplementationOnce(async () => { opened.resolve(); return next.response; });
    const transport = createRunTransport(request, thread.id);
    transport.setForeground(foreground.signal);
    const gate = frameGate();
    const agent = new ThreadAgent(thread, (path, init) => foregroundRequest(request, transport.current()!)(path, init),
      () => runId, vi.fn(), gate.schedule, undefined, undefined, undefined, transport);
    agent.replay = { runId, startSeq: 17 };
    const controller = controllerFor(agent, history(user));
    await controller.__internal_load();
    const running = controller.resume({ parentId: user.id });
    try {
      const before = waitForReply(controller, "Part one");
      first.writeAt(17, { type: "RUN_STARTED", threadId: thread.id, runId });
      first.writeAt(18, { type: "TEXT_MESSAGE_START", messageId: replyId, role: "assistant" });
      first.writeAt(19, { type: "TEXT_MESSAGE_CONTENT", messageId: replyId, delta: "Part one" });
      (await gate.frame)();
      await before;
      first.close();
      await opened.promise;
      expect(new Headers(request.mock.calls[1]![1]?.headers).get("last-event-id")).toBe("19");
      const after = waitForReply(controller, "Part one and two");
      next.writeAt(20, { type: "TEXT_MESSAGE_CONTENT", messageId: replyId, delta: " and two" });
      next.writeAt(21, { type: "TEXT_MESSAGE_END", messageId: replyId });
      next.writeAt(22, { type: "RUN_FINISHED", threadId: thread.id, runId });
      next.close();
      await after;
      await running;
      expect(agent.completed).toBe(true);
    } finally {
      foreground.abort();
      agent.abortRun();
      await running.catch(() => undefined);
    }
  });

  test("fails the run when the host refuses to reconnect it", async () => {
    const first = runStream();
    const foreground = new AbortController();
    const request = vi.fn<HostRequest>().mockResolvedValueOnce(first.response)
      .mockResolvedValueOnce(Response.json({ error: "not_found" }, { status: 404 }));
    const transport = createRunTransport(request, thread.id);
    transport.setForeground(foreground.signal);
    const gate = frameGate();
    const agent = new ThreadAgent(thread, (path, init) => foregroundRequest(request, transport.current()!)(path, init),
      () => runId, vi.fn(), gate.schedule, undefined, undefined, undefined, transport);
    agent.replay = { runId, startSeq: 17 };
    const controller = controllerFor(agent, history(user));
    await controller.__internal_load();
    const failed = Promise.withResolvers<void>();
    const running = controller.resume({ parentId: user.id }).catch(() => failed.resolve());
    try {
      first.writeAt(17, { type: "RUN_STARTED", threadId: thread.id, runId });
      first.close();
      await failed.promise;
      expect(request).toHaveBeenCalledTimes(2);
      expect(controller.isRunning()).toBe(false);
    } finally {
      foreground.abort();
      agent.abortRun();
      await running;
    }
  });

  test("reports a dropped HTTP stream before the run reaches a terminal event", async () => {
    const stream = runStream();
    const gate = frameGate();
    const agent = new ThreadAgent(thread, async () => stream.response, () => runId, vi.fn(), gate.schedule);
    const run = agent.runAgent();
    const dropped = expect(run).rejects.toThrow(/connection closed before the run finished/);
    replayPrefix(stream);
    await stream.drained;
    (await gate.frame)();
    stream.close();
    await dropped;
    expect(agent.completed).toBe(false);
  });
});

// React Native rejects a pending read with the socket error when the body is cancelled, unlike web streams.
function nativeStream() {
  const chunks: Uint8Array[] = [];
  let pending: PromiseWithResolvers<ReadableStreamReadResult<Uint8Array>> | undefined;
  const reads = Promise.withResolvers<void>();
  const reader = {
    read() {
      const chunk = chunks.shift();
      if (chunk) return Promise.resolve({ done: false as const, value: chunk });
      pending = Promise.withResolvers();
      reads.resolve();
      return pending.promise;
    },
    async cancel() { pending?.reject(new Error("Software caused connection abort")); pending = undefined; },
    releaseLock() {},
  };
  const response = {
    ok: true, status: 200, headers: new Headers({ "content-type": "text/event-stream" }), body: { getReader: () => reader },
  } as unknown as Response;
  const write = (...frames: object[]) => {
    const chunk = new TextEncoder().encode(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(""));
    if (pending) { pending.resolve({ done: false, value: chunk }); pending = undefined; } else chunks.push(chunk);
  };
  return { response, write, waiting: reads.promise, drop: () => reader.cancel() };
}

describe("a reply joined while it runs", () => {
  const now: ScheduleFrame = (flush) => { flush(); return () => undefined; };
  const finished = [
    { type: "RUN_STARTED", threadId: thread.id, runId },
    { type: "TEXT_MESSAGE_START", messageId: replyId, role: "assistant" },
    { type: "TEXT_MESSAGE_CONTENT", messageId: replyId, delta: "xong" },
    { type: "TEXT_MESSAGE_END", messageId: replyId },
    { type: "RUN_FINISHED", threadId: thread.id, runId },
  ];

  async function joinFinishedRun() {
    const stream = nativeStream();
    const foreground = new AbortController();
    const request = createHostRequest(host, key, async () => stream.response);
    const transport = createRunTransport(request, thread.id);
    transport.setForeground(foreground.signal);
    const agent = new ThreadAgent(thread, foregroundRequest(request, foreground.signal), () => runId, vi.fn(), now,
      undefined, undefined, undefined, transport);
    agent.replay = { runId, startSeq: 5 };
    const controller = controllerFor(agent, history(user, storedReply));
    await controller.__internal_load();
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const resumed = controller.resume({ parentId: storedReply.id });
    stream.write(...finished);
    await vi.waitFor(() => expect(controller.isRunning()).toBe(false));
    return { agent, stream, errors, resumed };
  }

  test("ends quietly when the chat reloads history while the finished run drains", async () => {
    const { agent, errors, resumed } = await joinFinishedRun();
    // A history import detaches the draining run (assistant-ui stopAgent with leaveRunning).
    await agent.detachActiveRun();
    await expect(resumed).resolves.toBeUndefined();
    expect(errors).not.toHaveBeenCalledWith("Agent execution failed:", expect.anything());
    errors.mockRestore();
  });

  test("ends quietly when the connection drops after the run finished", async () => {
    const { stream, errors, resumed } = await joinFinishedRun();
    await stream.waiting;
    await stream.drop();
    await expect(resumed).resolves.toBeUndefined();
    expect(errors).not.toHaveBeenCalledWith("Agent execution failed:", expect.anything());
    errors.mockRestore();
  });
});

test("a text send cut off before the host answers is reported and resent with the same run id", async () => {
  const stream = runStream();
  const bodies: string[] = [];
  let cut = true;
  const request = vi.fn<HostRequest>(async (_path, init) => {
    bodies.push(String(init?.body));
    if (cut) throw new TypeError("Network request failed");
    return stream.response;
  });
  const createRunId = vi.fn(() => crypto.randomUUID());
  const agent = new ThreadAgent(thread, request, createRunId, vi.fn(), (flush) => { flush(); return () => undefined; });
  const sends = { cutOff: vi.fn(), answered: vi.fn() };
  agent.sends = sends;
  const controller = controllerFor(agent, history(user, storedReply));
  await controller.__internal_load();
  const message = (text: string) => ({ role: "user" as const, content: [{ type: "text" as const, text }], attachments: [],
    parentId: storedReply.id, sourceId: null, runConfig: {}, createdAt: new Date(0), metadata: { custom: {} } });
  const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
  await controller.append(message("Xin chào 🌱")).catch(() => undefined);
  await vi.waitFor(() => expect(controller.isRunning()).toBe(false));
  errors.mockRestore();
  const firstRunId = (JSON.parse(bodies[0]!) as { runId: string }).runId;
  expect(sends.cutOff).toHaveBeenCalledExactlyOnceWith(firstRunId, "Xin chào 🌱");
  expect(sends.answered).not.toHaveBeenCalled();

  cut = false;
  agent.resendRunId = firstRunId;
  const sent = controller.append(message("Xin chào 🌱"));
  const received = waitForReply(controller, "Chào 🌱");
  replayPrefix(stream);
  await received;
  stream.write({ type: "TEXT_MESSAGE_END", messageId: replyId }, { type: "RUN_FINISHED", threadId: thread.id, runId: firstRunId });
  stream.close();
  await sent;
  expect((JSON.parse(bodies[1]!) as { runId: string }).runId).toBe(firstRunId);
  expect(createRunId).toHaveBeenCalledOnce();
  expect(sends.answered).toHaveBeenCalledExactlyOnceWith(firstRunId);
});

describe("a reply resumed from its stored start", () => {
  const now: ScheduleFrame = (flush) => { flush(); return () => undefined; };
  const stored = (seq: number, event: object) => ({ event: "message", seq, data: JSON.stringify(event) });
  const replyText = (controller: Controller) => controller.getMessages().find((message) => message.id === replyId)
    ?.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("");

  test("draws the stored reply before the host answers, then follows the host from the stored cursor", async () => {
    const stream = runStream();
    const answered = Promise.withResolvers<Response>();
    const fetcher = vi.fn<HostRequest>(() => answered.promise);
    const request = createHostRequest(host, key, fetcher);
    const foreground = new AbortController();
    const saved: { run?: LiveRun } = {};
    const log = createLiveRunLog({
      peek: () => saved.run, write: (_id, run) => { saved.run = run; }, remove: () => { delete saved.run; },
    }, thread.id);
    saved.run = { runId, startSeq: 5, headId: user.id, frames: [
      stored(5, { type: "RUN_STARTED", threadId: thread.id, runId }),
      stored(6, { type: "TEXT_MESSAGE_START", messageId: replyId, role: "assistant" }),
      stored(7, { type: "TEXT_MESSAGE_CONTENT", messageId: replyId, delta: "Chào " }),
    ] };
    const transport = createRunTransport(request, thread.id, log);
    transport.setForeground(foreground.signal);
    const agent = new ThreadAgent(thread, foregroundRequest(request, foreground.signal), () => runId, vi.fn(), now,
      undefined, undefined, undefined, transport);
    agent.replay = { runId, startSeq: 5 };
    agent.replayFrames = saved.run.frames;
    const controller = controllerFor(agent, history(user));
    await controller.__internal_load();
    const drawn = waitForReply(controller, "Chào ");
    const resumed = controller.resume({ parentId: user.id });
    await drawn;
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
    const [url, init] = fetcher.mock.calls[0]!;
    expect(url).toBe(`${host}/api/threads/${thread.id}/events?runId=${runId}`);
    expect(new Headers(init?.headers).get("Last-Event-ID")).toBe("7");
    answered.resolve(stream.response);
    stream.writeAt(8, { type: "TEXT_MESSAGE_CONTENT", messageId: replyId, delta: "🌱" });
    stream.writeAt(9, { type: "TEXT_MESSAGE_END", messageId: replyId });
    stream.writeAt(10, { type: "RUN_FINISHED", threadId: thread.id, runId });
    stream.close();
    await resumed;
    expect(replyText(controller)).toBe("Chào 🌱");
    expect(agent.completed).toBe(true);
    // The finished run is not stored any more.
    expect(saved.run).toBeUndefined();
  });

  test("a replay from the host keeps the reply's frames for the next screen", async () => {
    const stream = runStream();
    const request = createHostRequest(host, key, async () => stream.response);
    const foreground = new AbortController();
    const saved: { run?: LiveRun } = {};
    const log = createLiveRunLog({
      peek: () => saved.run, write: (_id, run) => { saved.run = run; }, remove: () => { delete saved.run; },
    }, thread.id);
    const transport = createRunTransport(request, thread.id, log);
    transport.setForeground(foreground.signal);
    const agent = new ThreadAgent(thread, foregroundRequest(request, foreground.signal), () => runId, vi.fn(), now,
      undefined, undefined, undefined, transport);
    agent.replay = { runId, startSeq: 5 };
    const controller = controllerFor(agent, history(user));
    await controller.__internal_load();
    const drawn = waitForReply(controller, "Chào 🌱");
    const resumed = controller.resume({ parentId: user.id });
    stream.writeAt(5, { type: "RUN_STARTED", threadId: thread.id, runId });
    stream.writeAt(6, { type: "TEXT_MESSAGE_START", messageId: replyId, role: "assistant" });
    stream.writeAt(7, { type: "TEXT_MESSAGE_CONTENT", messageId: replyId, delta: "Chào " });
    stream.writeAt(8, { type: "TEXT_MESSAGE_CONTENT", messageId: replyId, delta: "🌱" });
    await drawn;
    log.flush();
    expect(saved.run).toEqual({ runId, startSeq: 5, frames: [
      stored(5, { type: "RUN_STARTED", threadId: thread.id, runId }),
      stored(6, { type: "TEXT_MESSAGE_START", messageId: replyId, role: "assistant" }),
      stored(8, { type: "TEXT_MESSAGE_CONTENT", messageId: replyId, delta: "Chào 🌱" }),
    ] });
    stream.writeAt(9, { type: "TEXT_MESSAGE_END", messageId: replyId });
    stream.writeAt(10, { type: "RUN_FINISHED", threadId: thread.id, runId });
    stream.close();
    await resumed;
    expect(saved.run).toBeUndefined();
  });
});

test("mobile replay restores retry status and clears it on the next output", async () => {
  const stream = runStream();
  const gate = frameGate();
  const request = vi.fn<HostRequest>(async () => stream.response);
  const agent = new ThreadAgent(thread, request, () => runId, vi.fn(), gate.schedule);
  agent.replay = { runId, startSeq: 17 };
  const controller = controllerFor(agent, history(user));
  await controller.__internal_load();
  const resumed = controller.resume({ parentId: user.id });
  const retry = Promise.withResolvers<void>();
  const progress = Promise.withResolvers<void>();
  const unsubscribe = subscribeProviderRetry(() => {
    if (providerRetryLabel(thread.id)) retry.resolve();
    else progress.resolve();
  });
  try {
    stream.write({ type: "RUN_STARTED", threadId: thread.id, runId },
      { type: "CUSTOM", name: PROVIDER_RETRY_EVENT, value: { attempt: 2 } });
    await retry.promise;
    expect(providerRetryLabel(thread.id)).toBe("Reconnecting to the provider… (attempt 2)");
    stream.write({ type: "TEXT_MESSAGE_START", messageId: replyId, role: "assistant" },
      { type: "TEXT_MESSAGE_CONTENT", messageId: replyId, delta: "Back" });
    await progress.promise;
    (await gate.frame)();
    expect(providerRetryLabel(thread.id)).toBeUndefined();
    stream.write({ type: "TEXT_MESSAGE_END", messageId: replyId }, { type: "RUN_FINISHED", threadId: thread.id, runId });
    stream.close();
    await resumed;
    expect(request).toHaveBeenCalledOnce();
  } finally {
    unsubscribe();
  }
});

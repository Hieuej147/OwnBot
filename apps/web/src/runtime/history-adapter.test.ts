import { MessageRepository } from "@assistant-ui/core/internal";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, describe, expect, test, vi } from "vitest";
import { clearProviderRetry, providerRetryLabel, queryKeys, subscribeProviderRetry } from "@ownbot/client-core";
import { A2UI_ACTIVITY, PROVIDER_RETRY_EVENT, PROVIDER_RUN_ERROR_MESSAGES, type HtmlPageSurface } from "@ownbot/contracts";
import { applyThreadContextReset, threadMessagesQuery } from "../lib/threads/history.js";
import { clearActiveRun, getActiveRun } from "../lib/chat/active-run.js";
import { createHistoryAdapter } from "./history-adapter.js";

const THREAD_ID = "11111111-2222-4333-8444-555555555555";

function messagesResponse(): Response {
  return new Response(JSON.stringify({ messages: [], headId: null }), { status: 200 });
}

afterEach(() => {
  clearActiveRun(THREAD_ID, "run-1");
  clearProviderRetry(THREAD_ID, "run-1");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("history adapter message cache", () => {
  test("a history request started before a clear cannot restore earlier messages", async () => {
    const queryClient = new QueryClient();
    const reset = { resetSeq: 7, clearedAt: "2026-11-11T00:00:00.000Z" };
    let answer!: (response: Response) => void;
    const fetchMock = vi.fn(() => new Promise<Response>((resolve) => { answer = resolve; }));
    const loaded = createHistoryAdapter({ threadId: THREAD_ID, fetch: fetchMock, queryClient }).load();
    await applyThreadContextReset(queryClient, THREAD_ID, reset);
    answer(new Response(JSON.stringify({
      headId: "old", messages: [{ id: "old", parentId: null, role: "user", content: "Earlier", createdAt: reset.clearedAt, reactions: [] }],
    })));
    await expect(loaded).resolves.toMatchObject({ messages: [], headId: null });
    expect(queryClient.getQueryData(queryKeys.threadMessages(THREAD_ID))).toMatchObject({ reset, messages: [] });
    queryClient.clear();
  });

  test("load and fetchQuery on the same key make one request", async () => {
    const fetchMock = vi.fn(async () => messagesResponse());
    const queryClient = new QueryClient();
    const adapter = createHistoryAdapter({ threadId: THREAD_ID, fetch: fetchMock, queryClient });

    await adapter.load();
    await queryClient.fetchQuery({
      queryKey: queryKeys.threadMessages(THREAD_ID),
      queryFn: fetchMock,
      staleTime: 30_000,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    queryClient.clear();
  });

  test("load works without a query client", async () => {
    const fetchMock = vi.fn(async () => messagesResponse());
    const adapter = createHistoryAdapter({ threadId: THREAD_ID, fetch: fetchMock });

    const loaded = await adapter.load();

    expect(loaded.messages).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(`/api/threads/${THREAD_ID}/messages`);
  });

  test("active runs bypass cached history and request resume", async () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(queryKeys.threadMessages(THREAD_ID), { messages: [], headId: null });
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ messages: [], headId: null, activeRun: { runId: "run-1", startSeq: 41 } }), { status: 200 }),
    );
    const loaded = await createHistoryAdapter({ threadId: THREAD_ID, fetch: fetchMock, queryClient }).load();

    expect(loaded.unstable_resume).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(`/api/threads/${THREAD_ID}/messages`);
    expect(getActiveRun(THREAD_ID)).toBeUndefined();
    queryClient.clear();
  });

  test("retries an invalid history response and accepts the next valid response", async () => {
    const fetchMock = vi
      .fn<() => Promise<Response>>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ messages: [], headId: 7 }), { status: 200 }))
      .mockResolvedValueOnce(messagesResponse());

    await expect(createHistoryAdapter({ threadId: THREAD_ID, fetch: fetchMock }).load()).resolves.toMatchObject({
      messages: [],
      headId: null,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test("reports repeated contract errors and leaves cached history untouched", async () => {
    const previous = { messages: [], headId: "visible-message", activeRun: null };
    const queryClient = new QueryClient();
    queryClient.setQueryData(queryKeys.threadMessages(THREAD_ID), previous);
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ messages: [], headId: 7, activeRun: null }), { status: 200 }),
    );

    await expect(createHistoryAdapter({ threadId: THREAD_ID, fetch: fetchMock, queryClient }).load()).rejects.toThrow(
      "Invalid thread history response: headId: Expected string, received number",
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(queryClient.getQueryData(queryKeys.threadMessages(THREAD_ID))).toBe(previous);
    queryClient.clear();
  });

  test("resume reads from startSeq minus one and reloads server history after an interrupt", async () => {
    const assistant = {
      id: "server-assistant",
      parentId: "user-1",
      role: "assistant",
      content: "Approve this?",
      toolCalls: [{ id: "call-1", type: "function", function: { name: "rename_thread", arguments: "{}" } }],
      interrupts: [{
        id: "interrupt-1",
        reason: "tool_call",
        toolCallId: "call-1",
        metadata: { ownbot: {
          kind: "approval_required",
          botId: "bot-1",
          threadId: THREAD_ID,
          runId: "run-1",
          toolCallId: "call-1",
          toolName: "rename_thread",
        } },
      }],
      createdAt: "2026-10-23T10:00:00.000Z",
      reactions: [],
    };
    const eventStream = [
      { type: "TEXT_MESSAGE_START", messageId: "assistant-1", role: "assistant" },
      { type: "TEXT_MESSAGE_CONTENT", messageId: "assistant-1", delta: "Approve this?" },
      { type: "RUN_FINISHED", threadId: THREAD_ID, runId: "run-1", outcome: { type: "interrupt", interrupts: [{
        id: "interrupt-1",
        reason: "tool_call",
        toolCallId: "call-1",
        metadata: { ownbot: {
          kind: "approval_required",
          botId: "bot-1",
          threadId: THREAD_ID,
          runId: "run-1",
          toolCallId: "call-1",
          toolName: "rename_thread",
        } },
      }] } },
    ].map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
    const fetchMock = vi.fn(async (input: string | Request | URL) => {
      if (String(input).includes("/events?")) {
        return new Response(eventStream, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      if (String(input).endsWith("/messages")) {
        const active = fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/messages")).length === 1;
        return new Response(JSON.stringify(active
          ? { messages: [], headId: null, activeRun: { runId: "run-1", startSeq: 41 } }
          : { messages: [assistant], headId: "server-assistant", activeRun: null }), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${String(input)}`);
    });
    const onHistoryReload = vi.fn();
    const adapter = createHistoryAdapter({ threadId: THREAD_ID, fetch: fetchMock, onHistoryReload });
    await adapter.load();
    const abortSignal = new AbortController().signal;
    const options = {
      messages: [], runConfig: {}, abortSignal, context: {}, unstable_getMessage: () => assistant,
    } as unknown as Parameters<NonNullable<typeof adapter.resume>>[0];
    const results = [];
    for await (const result of adapter.resume!(options)) results.push(result);

    expect(fetchMock).toHaveBeenCalledWith(`/api/threads/${THREAD_ID}/events?after=40&runId=run-1`, { signal: abortSignal });
    expect(results[0]).toMatchObject({ content: [{ type: "text", text: "Approve this?" }], status: { type: "complete" } });
    expect(onHistoryReload).toHaveBeenCalledTimes(1);
    expect(onHistoryReload.mock.calls[0]?.[0].messages[0]?.message).toMatchObject({
      id: "server-assistant",
      status: { type: "requires-action", reason: "interrupt" },
    });
    expect(getActiveRun(THREAD_ID)).toBeUndefined();
  });

  test("resume refreshes a replaced page at its original message", async () => {
    const page: HtmlPageSurface = { surfaceId: crypto.randomUUID(), anchorMessageId: "original", toolCallId: "show",
      revision: 1, botName: "Scout", summary: "Page summary.", htmlPage: { title: "Page" } };
    const updated = { ...page, revision: 2, mutationToolCallId: "replace",
      htmlPage: { title: "Updated page", artifactId: crypto.randomUUID() } };
    const events = [
      { type: "ACTIVITY_SNAPSHOT", activityType: A2UI_ACTIVITY, messageId: page.surfaceId, replace: true, content: updated },
      { type: "RUN_FINISHED", threadId: THREAD_ID, runId: "run-1" },
    ].map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
    let loads = 0;
    const fetchMock = vi.fn(async (url: string | Request | URL) => {
      if (String(url).includes("/events?")) return new Response(events, { headers: { "content-type": "text/event-stream" } });
      const first = loads++ === 0;
      return Response.json({ headId: page.anchorMessageId, activeRun: first ? { runId: "run-1", startSeq: 41 } : null,
        messages: [{ id: page.anchorMessageId, parentId: null, role: "assistant", content: "",
          createdAt: new Date(0).toISOString(), reactions: [], surfaces: [first ? page : updated] }] });
    });
    const queryClient = new QueryClient();
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    const adapter = createHistoryAdapter({ threadId: THREAD_ID, fetch: fetchMock, queryClient });
    await adapter.load();
    const results = [];
    const options = { abortSignal: new AbortController().signal } as Parameters<typeof adapter.resume>[0];
    for await (const result of adapter.resume(options)) results.push(result);
    expect(results).not.toHaveLength(0);
    expect(results.flatMap((result) => result.content ?? [])).toEqual([]);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.threadSurface(THREAD_ID, page.surfaceId), exact: true });
    expect(queryClient.getQueryData(queryKeys.threadMessages(THREAD_ID))).toMatchObject({ messages: [{ surfaces: [updated] }] });
    queryClient.clear();
  });

  test("resume shows streamed text before the run ends and skips SSE comments", async () => {
    const encoder = new TextEncoder();
    const frame = (event: object) => encoder.encode(`data: ${JSON.stringify(event)}\n\n`);
    let pulls = 0;
    let continueAfterRetry!: () => void;
    const afterRetry = new Promise<void>((resolve) => { continueAfterRetry = resolve; });
    let markWaiting!: () => void;
    const waiting = new Promise<void>((resolve) => { markWaiting = resolve; });
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => { finish = resolve; });
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        pulls += 1;
        if (pulls === 1) {
          controller.enqueue(frame({ type: "CUSTOM", name: PROVIDER_RETRY_EVENT, value: {} }));
          return;
        }
        if (pulls === 2) {
          await afterRetry;
          controller.enqueue(frame({ type: "TEXT_MESSAGE_START", messageId: "assistant-1", role: "assistant" }));
          controller.enqueue(frame({ type: "TEXT_MESSAGE_CONTENT", messageId: "assistant-1", delta: "Hel" }));
          controller.enqueue(encoder.encode(": keepalive\n\n"));
          return;
        }
        // The client has read everything sent so far and waits for more: the run is still going.
        markWaiting();
        await finished;
        controller.enqueue(frame({ type: "TEXT_MESSAGE_CONTENT", messageId: "assistant-1", delta: "lo" }));
        controller.enqueue(frame({ type: "RUN_FINISHED", threadId: THREAD_ID, runId: "run-1" }));
        controller.close();
      },
    });
    const fetchMock = vi.fn(async (input: string | Request | URL) => {
      if (String(input).includes("/events?")) return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
      const first = fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/messages")).length === 1;
      return new Response(JSON.stringify({ messages: [], headId: null, activeRun: first ? { runId: "run-1", startSeq: 41 } : null }), { status: 200 });
    });
    const adapter = createHistoryAdapter({ threadId: THREAD_ID, fetch: fetchMock });
    await adapter.load();
    const options = { messages: [], runConfig: {}, abortSignal: new AbortController().signal, context: {}, unstable_getMessage: () => undefined } as unknown as Parameters<NonNullable<typeof adapter.resume>>[0];
    const results: { content: readonly unknown[]; status?: unknown }[] = [];
    const retry = new Promise<void>((resolve) => {
      const unsubscribe = subscribeProviderRetry(() => {
        if (providerRetryLabel(THREAD_ID)) { unsubscribe(); resolve(); }
      });
    });
    const consumed = (async () => { for await (const result of adapter.resume!(options)) results.push(result as never); })();

    await retry;
    expect(providerRetryLabel(THREAD_ID)).toBe("Reconnecting to the provider…");
    continueAfterRetry();
    await waiting;
    // Drain pending microtasks (no timer): every chunk already read has been handled.
    await new Promise((resolve) => setImmediate(resolve));
    expect(results.at(-1)).toMatchObject({ content: [{ type: "text", text: "Hel" }], status: { type: "running" } });
    expect(providerRetryLabel(THREAD_ID)).toBeUndefined();

    finish();
    await consumed;
    expect(results.at(-1)).toMatchObject({ content: [{ type: "text", text: "Hello" }], status: { type: "complete" } });
  });

  test.each([
    { code: "provider", message: PROVIDER_RUN_ERROR_MESSAGES.other, reason: "error" },
    { code: "cancelled", message: "Cancelled", reason: "cancelled" },
  ])("reports a resumed $code terminal only when it is a failure", async ({ code, message, reason }) => {
    const runId = "run-1";
    const events = [
      { type: "RUN_STARTED", threadId: THREAD_ID, runId },
      { type: "RUN_ERROR", threadId: THREAD_ID, runId, code, message },
    ].map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
    const fetchMock = vi.fn(async (input: string | Request | URL) => String(input).includes("/events?")
      ? new Response(events, { headers: { "content-type": "text/event-stream" } })
      : messagesResponse());
    const onResumeError = vi.fn();
    const onHistoryReload = vi.fn();
    const adapter = createHistoryAdapter({
      threadId: THREAD_ID, fetch: fetchMock, initialHistory: { messages: [], headId: null, activeRun: { runId, startSeq: 41 } },
      onResumeError, onHistoryReload,
    });
    const options = { abortSignal: new AbortController().signal } as Parameters<typeof adapter.resume>[0];
    const results = [];
    for await (const result of adapter.resume(options)) results.push(result);

    expect(results.at(-1)).toMatchObject({ content: [], status: { type: "incomplete", reason } });
    if (code === "provider") expect(onResumeError).toHaveBeenCalledExactlyOnceWith(new Error(message), runId);
    else expect(onResumeError).not.toHaveBeenCalled();
    expect(onHistoryReload).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ messages: [], headId: null }));
  });

  test("a reactions observer leaving mid-flight does not cancel the history load", async () => {
    const fetchMock = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return messagesResponse();
    });
    vi.stubGlobal("fetch", fetchMock);
    const queryClient = new QueryClient();
    // The reactions of the open thread read the same cache entry, usually before the history does.
    const unsubscribe = new QueryObserver(queryClient, threadMessagesQuery(THREAD_ID)).subscribe(() => {});
    const loading = createHistoryAdapter({ threadId: THREAD_ID, fetch: fetchMock, queryClient }).load();
    unsubscribe();

    await expect(loading).resolves.toMatchObject({ messages: [] });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    queryClient.clear();
  });
});

describe("history adapter message tree", () => {
  const row = (id: string, parentId: string | null, role: "user" | "assistant") => ({
    id,
    parentId,
    role,
    content: id,
    createdAt: "2026-10-15T10:00:00.000Z",
    reactions: [],
  });

  test("uses the server's parents and head instead of chaining the list", async () => {
    // u1 has two replies; the server's active branch ends at the first one.
    const body = {
      messages: [row("u1", null, "user"), row("a1", "u1", "assistant"), row("a2", "u1", "assistant")],
      headId: "a1",
    };
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(body), { status: 200 }));

    const loaded = await createHistoryAdapter({ threadId: THREAD_ID, fetch: fetchMock }).load();

    expect(loaded.headId).toBe("a1");
    expect(loaded.messages.map((item) => [item.message.id, item.parentId])).toEqual([
      ["u1", null],
      ["a1", "u1"],
      ["a2", "u1"],
    ]);
    const repository = new MessageRepository();
    repository.import(loaded);
    expect(repository.getMessages().map((message) => message.id)).toEqual(["u1", "a1"]);
  });

  test("an unknown thread (404) loads empty, with no head", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ error: "not_found" }), { status: 404 }));
    const loaded = await createHistoryAdapter({ threadId: THREAD_ID, fetch: fetchMock }).load();
    expect(loaded).toEqual({ headId: null, messages: [] });
  });
});

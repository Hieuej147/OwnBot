import { EventType } from "@ag-ui/core";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { ClearThreadContextResponseSchema, PROVIDER_ACTIVITY_TOOL, TASK_REPORT_EVENT, ThreadHistoryResponseSchema, defaultPolicy } from "@ownbot/contracts";
import {
  appendMessages, createBot, createBotMemory, createChannel, createRun, createThread, deleteUsersByIds, ensureChannelExecutionThread,
  getThreadForUser, insertEvents, listAuditEvents, listHistoryWorkSteps, lockThreadForWrite, setThreadMemoryDelivered,
  type MessageToAppend, type Thread,
} from "@ownbot/db";
import { seedBot } from "@ownbot/db/test-seed";
import { createActionGateway, createDbAuditStore } from "@ownbot/runner/gateway/gateway.ts";
import { governedTools, runTools } from "@ownbot/runner/tools/governed.ts";
import {
  asUser, createAgentHarness, getMessages, postRun, readSseEvents, runBody, scriptedRuntime, seedActor, type AgentHarness,
} from "./harness.ts";

const enabled = process.env.VERIFY_DATABASE === "1";
const allow = defaultPolicy();

interface ReadResult {
  messages: { messageId: string; text: string }[];
  nextCursor: string | null;
}
interface SearchResult {
  messages: { threadId: string; messageId: string; excerpt: string }[];
}

describe.skipIf(!enabled)("private chat history and context reset", () => {
  let harness: AgentHarness;
  const actors: string[] = [];
  const runtime = scriptedRuntime();
  const started = new Date("2026-10-03T08:00:00.000Z");

  beforeAll(() => { harness = createAgentHarness({ runtime: runtime.runtime }); });
  afterAll(async () => {
    if (!harness) return;
    await harness.runs.drain();
    await deleteUsersByIds(harness.db, actors);
    await harness.close();
  });

  async function actor() {
    const userId = await seedActor(harness.db);
    actors.push(userId);
    const bot = await seedBot(harness.db, { userId });
    const scope = { userId, botId: bot.id };
    return { ...scope, thread: await createThread(harness.db, scope) };
  }

  function append(thread: Thread, entries: MessageToAppend[], createdAt = started) {
    return appendMessages(harness.db, {
      userId: thread.userId, threadId: thread.id, parentId: thread.headMessageId, messages: entries, createdAt,
    });
  }

  const message = (id: string, text: string): MessageToAppend => ({ id, role: "user", content: { text } });

  async function toolCalls(thread: Thread) {
    const run = await createRun(harness.db, { threadId: thread.id, status: "running" });
    const { db } = harness;
    const config = runTools({ connectors: [], policy: allow, initiator: "person", mode: "always_allow" });
    const stored = new Map<string, string>();
    const tools = governedTools({
      ...config, db, scope: { userId: thread.userId, botId: thread.botId, threadId: thread.id, runId: run.id, initiator: "person" },
      gateway: createActionGateway({ audit: createDbAuditStore(db), policies: { load: async () => allow }, mode: "always_allow" }),
      storedArguments: async (id) => stored.get(id)!,
    });
    const call = tools.tools.find(({ name }) => name === "tool_call")!;
    return {
      runId: run.id,
      async call<T>(name: "history_search" | "history_read", args: Record<string, unknown>) {
        const toolCallId = crypto.randomUUID();
        const input = { id: name, arguments: args };
        stored.set(toolCallId, JSON.stringify(input));
        return await call.execute(input, { toolCallId }) as T;
      },
    };
  }

  function reset(userId: string, threadId: string) {
    return harness.app.request(`/api/threads/${threadId}/clear-context`, { method: "POST", headers: asUser(userId) });
  }

  test("search ranks the current chat first and matches NFC Vietnamese across the same bot's active chats", async () => {
    const own = await actor();
    const foreign = await actor();
    const side = await createThread(harness.db, own);
    const empty = await createThread(harness.db, own);
    const otherBot = await createBot(harness.db, { userId: own.userId, name: "Other bot" });
    const otherBotThread = await createThread(harness.db, { userId: own.userId, botId: otherBot.id });
    const channel = await createChannel(harness.db, { userId: own.userId, name: "Group" });
    const group = (await ensureChannelExecutionThread(harness.db, { ...own, channelId: channel.id }))!;
    await append(own.thread, [message("current", "Lịch uống cà phê Bearer sensitivevalue".normalize("NFD"))]);
    const later = new Date(started.getTime() + 1_000);
    await append(side, [message("side", "Hẹn uống cà phê")], later);
    await append(foreign.thread, [message("foreign", "cà phê")], later);
    await append(otherBotThread, [message("other-bot", "cà phê")], later);
    await append(group, [message("group", "cà phê")], later);
    const tool = await toolCalls(own.thread);

    const found = await tool.call<SearchResult>("history_search", { query: "cà phê".normalize("NFD") });
    expect(found.messages.map(({ messageId }) => messageId)).toEqual(["current", "side"]);
    expect(found.messages[0]!.excerpt).toContain("cà phê Bearer [redacted]");
    expect(await tool.call<SearchResult>("history_search", { query: "sensitivevalue" })).toMatchObject({ messages: [] });
    expect(await tool.call<SearchResult>("history_search", { query: "cà phê", after: later.toISOString() }))
      .toMatchObject({ messages: [{ messageId: "side" }] });
    expect(await tool.call<SearchResult>("history_search", { query: "cà phê", threadId: foreign.thread.id }))
      .toMatchObject({ messages: [] });
    const listed = await tool.call<{ threads: { threadId: string }[] }>("history_search", {});
    expect(listed.threads.map(({ threadId }) => threadId)).toEqual([side.id, own.thread.id]);
    expect(await tool.call("history_search", { threadId: empty.id })).toMatchObject({ threads: [] });
    for (const threadId of [group.id, otherBotThread.id, foreign.thread.id]) {
      await expect(tool.call("history_read", { threadId })).rejects.toMatchObject({ code: "refused", message: "History is unavailable." });
    }
    const groupReset = await reset(own.userId, group.id);
    expect(groupReset.status).toBe(404);
    expect(await groupReset.json()).toEqual({ error: "not_found" });
    expect(await listAuditEvents(harness.db, { userId: own.userId, run: { threadId: own.thread.id, runId: tool.runId } }))
      .toContainEqual(expect.objectContaining({ eventType: "action.decided", action: "history_search", intent: "read" }));
  });

  test("clear context masks ownership, refuses an active run, and revokes cursors while retaining the transcript", async () => {
    const own = await actor();
    const foreign = await actor();
    const reader = await createThread(harness.db, own);
    const tool = await toolCalls(reader);
    const previous = await createRun(harness.db, { threadId: own.thread.id, status: "completed" });
    const workScope = { userId: own.userId, threadId: own.thread.id, runId: crypto.randomUUID() };
    await appendMessages(harness.db, {
      ...workScope, parentId: null, createdAt: started,
      messages: [
        message("old-1", "archaeology"),
        {
          id: "old-2", role: "assistant", runId: previous.id, content: {
            text: "archaeology",
            providerState: [{ target: { kind: "message" }, source: { kind: "cli", provider: "claude" }, value: "old-session" }],
          },
        },
        message("old-3", "archaeology"),
      ],
      events: () => [
        { runId: previous.id, type: "TOOL_CALL_START", payload: { toolCallId: "native", toolCallName: PROVIDER_ACTIVITY_TOOL } },
        { runId: previous.id, type: "TOOL_CALL_ARGS", payload: { toolCallId: "native", delta: '{"tool":"Bash","input":"private argument"}' } },
      ],
    });
    expect(await listHistoryWorkSteps(harness.db, workScope)).toEqual(["Bash"]);
    const saved = await createBotMemory(harness.db, { ...own, text: "Use metric units", inclusion: "essential" });
    expect(saved.status).toBe("saved");
    await setThreadMemoryDelivered(harness.db, { userId: own.userId, threadId: own.thread.id, delivered: { memories: [], storedCount: 0, limit: 64 } });

    const first = await tool.call<ReadResult>("history_read", { threadId: own.thread.id, limit: 1 });
    expect(first.messages.map(({ messageId }) => messageId)).toEqual(["old-3"]);
    expect(first.nextCursor).toBeTruthy();
    const second = await tool.call<ReadResult>("history_read", { cursor: first.nextCursor, limit: 1 });
    expect(second.messages.map(({ messageId }) => messageId)).toEqual(["old-2"]);
    const tampered = first.nextCursor!.replace(/.$/, (last) => last === "a" ? "b" : "a");
    await expect(tool.call("history_read", { cursor: tampered })).rejects.toMatchObject({ code: "refused" });

    for (const threadId of [own.thread.id, crypto.randomUUID(), "invalid"]) {
      const masked = await reset(foreign.userId, threadId);
      expect(masked.status).toBe(404);
      expect(await masked.json()).toEqual({ error: "not_found" });
    }
    const busy = await reset(own.userId, reader.id);
    expect(busy.status).toBe(409);
    expect(await busy.json()).toEqual({ error: "thread_busy" });
    const clear = await reset(own.userId, own.thread.id);
    expect(clear.status).toBe(200);
    const { resetSeq } = await clear.json() as { resetSeq: number };
    expect(resetSeq).toBeGreaterThan(0);
    expect(await getThreadForUser(harness.db, { userId: own.userId, threadId: own.thread.id }))
      .toMatchObject({ resetSeq, memoryDelivered: null });
    expect(await listHistoryWorkSteps(harness.db, workScope)).toEqual([]);

    await expect(tool.call("history_read", { cursor: first.nextCursor })).rejects.toMatchObject({
      code: "refused", message: "Invalid history cursor. Start a new read.",
    });
    await expect(tool.call("history_read", { threadId: own.thread.id, messageId: "old-2" })).rejects.toMatchObject({ code: "refused" });
    expect(await tool.call("history_read", { threadId: own.thread.id })).toMatchObject({ messages: [], nextCursor: null });
    expect(await tool.call("history_search", { query: "archaeology" })).toMatchObject({ messages: [] });

    const currentId = crypto.randomUUID();
    runtime.next(async ({ runId, threadId, messages }, push) => {
      expect(messages.map(({ id }) => id)).toEqual([currentId]);
      expect(messages[0]?.text).toContain("<bot-memory>");
      expect(messages[0]?.text).toContain("Use metric units");
      await push({ type: "run.completed", payload: { threadId, runId } });
    });
    const response = await postRun(harness.app, { userId: own.userId, botId: own.botId, body: runBody({
      threadId: own.thread.id, messages: [{ id: currentId, role: "user", content: "Start fresh" }],
    }) });
    expect(response.status).toBe(200);
    expect(await readSseEvents(response)).toContainEqual(expect.objectContaining({ type: EventType.RUN_FINISHED }));
    expect(await tool.call("history_read", { threadId: own.thread.id })).toMatchObject({ messages: [{ messageId: currentId }] });
    expect(await tool.call("history_search", { query: "fresh" })).toMatchObject({ messages: [{ messageId: currentId }] });
    const transcript = await getMessages(harness.app, { userId: own.userId, threadId: own.thread.id });
    expect(ThreadHistoryResponseSchema.parse(await transcript.json()).messages.map(({ id }) => id)).toEqual([currentId]);
    const exported = await harness.app.request(`/api/threads/${own.thread.id}/export?format=json`, { headers: asUser(own.userId) });
    expect(await exported.json()).toMatchObject({
      messages: expect.arrayContaining([expect.objectContaining({ id: "old-2", text: "archaeology" })]),
    });
  });

  test("returns the latest reset with empty history and reads each side of its boundary", async () => {
    const own = await actor();
    const foreign = await actor();
    const url = `/api/threads/${own.thread.id}`;
    const request = (suffix: string, userId = own.userId) => harness.app.request(`${url}${suffix}`, { headers: asUser(userId) });
    const history = async (query = "") => ThreadHistoryResponseSchema.parse(await (await request(`/messages${query}`)).json());
    const detail = await request("");
    expect(detail.status).toBe(200);
    expect(await detail.json()).toMatchObject({ thread: { id: own.thread.id, botId: own.botId, unread: false } });
    const invalidHistory = await request("/messages?scope=invalid");
    expect(invalidHistory.status).toBe(400);
    for (const id of ["invalid", crypto.randomUUID(), foreign.thread.id]) {
      for (const suffix of ["", "/messages?scope=invalid"]) {
        const hidden = await harness.app.request(`/api/threads/${id}${suffix}`, { headers: asUser(own.userId) });
        expect(hidden.status).toBe(404);
        expect(await hidden.json()).toEqual({ error: "not_found" });
      }
    }
    await append(own.thread, [message("old-first", "Old first"), message("old-last", "Old last")]);
    const initial = ClearThreadContextResponseSchema.parse(await (await reset(own.userId, own.thread.id)).json());
    expect(await history()).toMatchObject({ reset: initial, messages: [], headId: null });
    const activity = await harness.app.request("/api/bots", { headers: asUser(own.userId) });
    expect(await activity.json()).toMatchObject({ bots: expect.arrayContaining([
      expect.objectContaining({ id: own.botId, lastActivityAt: null, lastMessagePreview: null }),
    ]) });

    const currentThread = (await getThreadForUser(harness.db, { userId: own.userId, threadId: own.thread.id }))!;
    await append(currentThread, [message("new-first", "New first"), message("new-middle", "New middle"), message("new-last", "New last")]);
    const current = await history();
    expect(current.messages.map(({ id, parentId }) => [id, parentId])).toEqual([["new-first", null], ["new-middle", "new-first"], ["new-last", "new-middle"]]);
    expect((await history("?scope=earlier")).messages.map(({ id }) => id)).toEqual(["old-first", "old-last"]);
    expect((await request("/messages?scope=earlier", foreign.userId)).status).toBe(404);

    const latest = ClearThreadContextResponseSchema.parse(await (await reset(own.userId, own.thread.id)).json());
    expect(latest.resetSeq).toBeGreaterThan(initial.resetSeq);
    expect(await history()).toMatchObject({ reset: latest, messages: [], headId: null });
    expect((await history("?scope=earlier")).messages.map(({ id }) => id)).toEqual(["old-first", "old-last", "new-first", "new-middle", "new-last"]);
  });

  test("history task reports page by sequence within each context and hide foreign threads", async () => {
    const own = await actor();
    const foreign = await actor();
    const scope = { userId: own.userId, threadId: own.thread.id };
    const appendReports = (count: number) => harness.db.transaction(async (tx) => {
      await lockThreadForWrite(tx, scope);
      return insertEvents(tx, { threadId: scope.threadId, events: Array.from({ length: count }, () => ({
        type: "CUSTOM", payload: { name: TASK_REPORT_EVENT, value: {
          taskId: crypto.randomUUID(), runId: crypto.randomUUID(), status: "ready_for_review", title: "Report", preview: "Done", afterMessageId: null,
        } },
      })) });
    });
    const earlier = await appendReports(105);
    expect((await reset(own.userId, own.thread.id)).status).toBe(200);
    const current = await appendReports(102);
    const request = (path: string, userId = own.userId) => harness.app.request(`/api/threads/${own.thread.id}/${path}`, { headers: asUser(userId) });
    for (const [historyScope, rows] of [["current", current], ["earlier", earlier]] as const) {
      const history = ThreadHistoryResponseSchema.parse(await (await request(`messages?scope=${historyScope}`)).json());
      expect(history.taskReports?.map(({ seq }) => seq)).toEqual(rows.slice(-100).map(({ seq }) => seq));
      expect(history.taskReportsNextCursor).toBe(rows.at(-100)!.seq);
      if (historyScope === "current") await appendReports(1);
      const path = `task-reports?scope=${historyScope}&cursor=${history.taskReportsNextCursor}`;
      const response = await request(path);
      expect(response.status).toBe(200);
      const page = await response.json() as { taskReports: { seq: number }[]; nextCursor: number | null };
      expect(page.taskReports.map(({ seq }) => seq)).toEqual(rows.slice(0, -100).map(({ seq }) => seq));
      expect(page.nextCursor).toBeNull();
      const hidden = await request(path, foreign.userId);
      expect(hidden.status).toBe(404);
      expect(await hidden.json()).toEqual({ error: "not_found" });
    }
  });

  test("search and read fit their serialized caps, and a long message continues in its own cursor", async () => {
    const own = await actor();
    const payload = `budget ${'"🚀\n'.repeat(6_000)}ending`;
    await append(own.thread, Array.from({ length: 15 }, (_, index) => message(`${index}${'"'.repeat(350)}`, payload)));
    const tool = await toolCalls(own.thread);
    const search = await tool.call<SearchResult>("history_search", { query: "budget", limit: 10 });
    expect(search.messages.length).toBeGreaterThan(0);
    expect(search.messages.every(({ excerpt }) => excerpt.length <= 400)).toBe(true);
    expect(JSON.stringify(search).length).toBeLessThanOrEqual(8_000);

    const page = await tool.call<ReadResult>("history_read", { limit: 20 });
    expect(JSON.stringify(page).length).toBeLessThanOrEqual(16_000);
    expect(page.nextCursor).toBeTruthy();
    const next = await tool.call<ReadResult>("history_read", { cursor: page.nextCursor, limit: 20 });
    expect(next.messages[0]?.messageId).not.toBe(page.messages.at(-1)?.messageId);
    let part = await tool.call<ReadResult>("history_read", { messageId: page.messages[0]!.messageId });
    expect(part.nextCursor).toBeTruthy();
    let full = part.messages[0]!.text;
    for (let count = 0; part.nextCursor && count < 5; count++) {
      expect(JSON.stringify(part).length).toBeLessThanOrEqual(16_000);
      part = await tool.call<ReadResult>("history_read", { cursor: part.nextCursor });
      full += part.messages[0]!.text;
    }
    expect(part.nextCursor).toBeNull();
    expect(JSON.stringify(part).length).toBeLessThanOrEqual(16_000);
    expect(full).toBe(payload);
  });
});

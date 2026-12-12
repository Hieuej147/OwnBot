import type { BaseEvent } from "@ag-ui/core";
import { afterEach, describe, expect, test } from "vitest";
import { ThreadHistoryResponseSchema } from "@ownbot/contracts";
import { compareProjection } from "@ownbot/core";
import { deleteUsersByIds, loadMessages, loadThreadEvents } from "@ownbot/db";
import { type AgentRuntime } from "@ownbot/runner/executor/agent-runtime.ts";
import { parseRemoteAgentSettings } from "@ownbot/runner/env.ts";
import { toThreadMessages } from "@ownbot/client-core";
import { foldResumeEvents } from "@ownbot/client-core";
import { startAgUiEmulator } from "./agui-emulator.ts";
import { type AgentHarness, createAgentHarness, getMessages, postRun, readSseEvents, runBody, seedActor, asUser } from "./harness.ts";

const enabled = process.env.VERIFY_DATABASE === "1";
describe.skipIf(!enabled)("reasoning storage and privacy", () => {
  const cleanup: Array<() => Promise<void>> = [];
  afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
  async function actor(harness: AgentHarness) {
    const userId = await seedActor(harness.db);
    cleanup.push(async () => { await harness.runs.drain(); await deleteUsersByIds(harness.db, [userId]); await harness.close(); });
    return userId;
  }
  const block = (id: string, delta: string, subagentRunId?: string) => [
    { type: "REASONING_START", messageId: id, subagentRunId },
    { type: "REASONING_MESSAGE_START", messageId: id, role: "reasoning", subagentRunId },
    { type: "REASONING_MESSAGE_CONTENT", messageId: id, delta, subagentRunId },
    { type: "REASONING_MESSAGE_END", messageId: id, subagentRunId },
    { type: "REASONING_END", messageId: id, subagentRunId },
  ];

  test("mid-run GET and reconnect leave the running run's reasoning to the live stream", async () => {
    let emitted!: () => void;
    const ready = new Promise<void>((resolve) => { emitted = resolve; });
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const runtime: AgentRuntime = { async run(input, emit) {
      for (const frame of [...block("r", "thinking"), { type: "TEXT_MESSAGE_START", messageId: "a", role: "assistant" }, { type: "TEXT_MESSAGE_CONTENT", messageId: "a", delta: "answer" }]) await emit(frame as BaseEvent);
      emitted();
      await held;
      await emit({ type: "TEXT_MESSAGE_END", messageId: "a" } as BaseEvent);
      await emit({ type: "RUN_FINISHED", threadId: input.threadId, runId: input.runId } as BaseEvent);
    } };
    const harness = createAgentHarness({ runtime });
    const userId = await actor(harness);
    const threadId = crypto.randomUUID();
    const userMessageId = crypto.randomUUID();
    const posted = postRun(harness.app, { userId, body: runBody({ threadId, messages: [{ id: userMessageId, role: "user", content: "hi" }] }) }).then(readSseEvents);
    cleanup.push(async () => { release(); await posted.catch(() => {}); });
    await ready;

    const listed = ThreadHistoryResponseSchema.parse(await (await getMessages(harness.app, { userId, threadId })).json());
    expect(listed.activeRun).not.toBeNull();
    expect(listed.messages.map((m) => [m.id, m.role])).toEqual([[userMessageId, "user"]]);
    expect(listed.headId).toBe(userMessageId);
    const connected = harness.app.request(`/api/threads/${threadId}/events`, { headers: { ...asUser(userId) } });
    expect((await connected).status).toBe(200);
    release();
    const [reconnect] = await Promise.all([readSseEvents(await connected), posted]);
    const snapshot = reconnect[0] as BaseEvent & { messages: Array<{ id: string; role: string }> };
    expect(snapshot.type).toBe("MESSAGES_SNAPSHOT");
    expect(snapshot.messages.map((m) => m.id)).toEqual([userMessageId]);
    const history = toThreadMessages(listed.messages, listed.headId).messages.flatMap(({ message }) => message.role === "assistant" ? message.content : []);
    const resumed = foldResumeEvents(reconnect.slice(1)).content ?? [];
    expect([...history, ...resumed].filter((p) => p.type === "reasoning").map((p) => p.type === "reasoning" && p.text)).toEqual(["thinking"]);

    await harness.runs.drain();
    const done = ThreadHistoryResponseSchema.parse(await (await getMessages(harness.app, { userId, threadId })).json());
    expect(done.messages.map((m) => [m.id, m.role, m.parentId])).toEqual([[userMessageId, "user", null], ["r", "reasoning", userMessageId], ["a", "assistant", "r"]]);
    expect(done.headId).toBe("a");
  });

  test("a run cancelled while reasoning leaves the bot preview on the conversation", async () => {
    const holder: { harness?: AgentHarness } = {};
    const runtime: AgentRuntime = { async run(input, emit) {
      for (const frame of block("r", "secretthought").slice(0, 3)) await emit(frame as BaseEvent);
      expect(holder.harness!.runs.stop({ threadId: input.threadId, runId: input.runId, reason: "stop" })).toBe("stopping");
      await emit({ type: "RUN_ERROR", code: "cancelled", message: "cancelled" } as BaseEvent);
    } };
    const harness = createAgentHarness({ runtime });
    holder.harness = harness;
    const userId = await actor(harness);
    const threadId = crypto.randomUUID();
    const live = await readSseEvents(await postRun(harness.app, { userId, body: runBody({ threadId, messages: [{ id: crypto.randomUUID(), role: "user", content: "the question" }] }) }));
    expect(live.at(-1)).toMatchObject({ type: "RUN_ERROR", code: "cancelled" });
    await harness.runs.drain();
    expect((await loadMessages(harness.db, { userId, threadId })).map((m) => m.role)).toEqual(["user", "reasoning"]);
    const listed = await (await harness.app.request("/api/bots", { headers: { ...asUser(userId) } })).json() as { bots: Array<{ lastMessagePreview: string | null }> };
    expect(listed.bots.map((bot) => bot.lastMessagePreview)).toEqual(["the question"]);
  });

  test("remote text open across reasoning replays in the order it streamed", async () => {
    const frames = [
      { type: "TEXT_MESSAGE_START", messageId: "a", role: "assistant" },
      { type: "TEXT_MESSAGE_CONTENT", messageId: "a", delta: "before" },
      ...block("r", "thinking"),
      { type: "TEXT_MESSAGE_CONTENT", messageId: "a", delta: "after" },
      { type: "TEXT_MESSAGE_END", messageId: "a" },
    ];
    const emulator = await startAgUiEmulator({ kind: "replay", frames: [{ type: "RUN_STARTED", threadId: "t", runId: "r" }, ...frames, { type: "RUN_FINISHED", threadId: "t", runId: "r" }] });
    cleanup.push(() => emulator.stop());
    const harness = createAgentHarness({ remoteAgents: parseRemoteAgentSettings({ REMOTE_AGENT_PRIVATE_ORIGINS: emulator.origin }) });
    const userId = await actor(harness);
    const created = await harness.app.request("/api/bots", { method: "POST", headers: { ...asUser(userId), "content-type": "application/json" }, body: JSON.stringify({ name: "Remote", runtime: { kind: "agui_remote", endpointUrl: emulator.url } }) });
    const botId = (await created.json() as { bot: { id: string } }).bot.id;
    const threadId = crypto.randomUUID();
    const live = await readSseEvents(await postRun(harness.app, { userId, botId, body: runBody({ threadId, messages: [{ id: crypto.randomUUID(), role: "user", content: "hi" }] }) }));
    expect(live.at(-1)?.type).toBe("RUN_FINISHED");
    await harness.runs.drain();
    const history = ThreadHistoryResponseSchema.parse(await (await getMessages(harness.app, { userId, threadId })).json());
    const replay = toThreadMessages(history.messages, history.headId).messages.flatMap(({ message }) => message.role === "assistant" ? message.content : []);
    const shape = (parts: ReadonlyArray<{ type: string; text?: string }>) => parts.map((p) => `${p.type}:${p.text ?? ""}`);
    expect(shape(replay)).toEqual(["text:before", "reasoning:thinking", "text:after"]);
    expect(shape(foldResumeEvents(live).content ?? [])).toEqual(shape(replay));
  });

  test.each([false, true])("reload keeps interleaved reasoning and privacy (remote=%s)", async (remote) => {
    const transcriptRoles: string[][] = [];
    const frames = [
      ...block("r1", "secretthought ".repeat(3000)),
      { type: "TOOL_CALL_START", toolCallId: "c", toolCallName: "worker" },
      { type: "TOOL_CALL_END", toolCallId: "c" },
      { type: "SUBAGENT_STARTED", subagentRunId: "s", name: "worker", parentToolCallId: "c" },
      ...block("rs", "nestedthought", "s"),
      { type: "SUBAGENT_FINISHED", subagentRunId: "s" },
      ...block("r2", "secondthought"),
      { type: "TEXT_MESSAGE_START", messageId: "a", role: "assistant" },
      { type: "TEXT_MESSAGE_CONTENT", messageId: "a", delta: "answer" },
      { type: "TEXT_MESSAGE_END", messageId: "a" },
      { type: "REASONING_MESSAGE_CHUNK", messageId: "stopped", delta: "unfinishedthought" },
    ];
    const runtime: AgentRuntime = { async run(input, emit) {
      transcriptRoles.push(input.messages.map((m) => m.role));
      for (const frame of frames) await emit(frame as BaseEvent);
      await emit({ type: "RUN_FINISHED", threadId: input.threadId, runId: input.runId } as BaseEvent);
    } };
    let harness: AgentHarness;
    let botId: string | undefined;
    let emulator: Awaited<ReturnType<typeof startAgUiEmulator>> | undefined;
    if (remote) {
      emulator = await startAgUiEmulator({ kind: "replay", frames: [{ type: "RUN_STARTED", threadId: "t", runId: "r" }, ...frames, { type: "RUN_FINISHED", threadId: "t", runId: "r" }] });
      cleanup.push(() => emulator!.stop());
      const origin = new URL(emulator.url).origin;
      harness = createAgentHarness({ remoteAgents: parseRemoteAgentSettings({ REMOTE_AGENT_PRIVATE_ORIGINS: origin }) });
    } else harness = createAgentHarness({ runtime });
    const userId = await actor(harness);
    if (remote) {
      const response = await harness.app.request("/api/bots", { method: "POST", headers: { ...asUser(userId), "content-type": "application/json" }, body: JSON.stringify({ name: "Remote", runtime: { kind: "agui_remote", endpointUrl: emulator!.url } }) });
      expect(response.status).toBe(201);
      botId = (await response.json() as { bot: { id: string } }).bot.id;
    }
    const threadId = crypto.randomUUID();
    const response = await postRun(harness.app, { userId, botId, body: runBody({ threadId, messages: [{ id: crypto.randomUUID(), role: "user", content: "hi" }] }) });
    const live = await readSseEvents(response);
    expect(live.at(-1)?.type).toBe("RUN_FINISHED");
    await harness.runs.drain();
    const stored = await loadMessages(harness.db, { userId, threadId });
    const log = await loadThreadEvents(harness.db, { userId, threadId });
    expect(compareProjection(log, stored).problems).toEqual([]);
    expect(stored.find((m) => m.id === "rs")?.content).toMatchObject({ text: "nestedthought", subagent: { runId: "s" } });
    expect(stored.find((m) => m.id === "rs")?.content).not.toHaveProperty("subagentRunId");
    expect(stored.map((m) => m.role)).toEqual(["user", "reasoning", "assistant", "reasoning", "reasoning", "assistant", "reasoning"]);
    const history = ThreadHistoryResponseSchema.parse(await (await getMessages(harness.app, { userId, threadId })).json());
    expect(history.messages.find((m) => m.id === "r1")?.reasoning?.truncated).toBe(true);
    expect(history.messages.find((m) => m.id === "stopped")?.reasoning?.interrupted).toBe(true);
    const replay = toThreadMessages(history.messages, history.headId);
    const parts = replay.messages.flatMap(({ message }) => message.role === "assistant" ? message.content : []);
    expect(parts.map((p) => p.type)).toEqual(["reasoning", "tool-call", "reasoning", "text", "reasoning"]);
    const nested = parts.find((p) => p.type === "tool-call");
    expect(nested?.type === "tool-call" && nested.messages?.[0]?.content[0]).toMatchObject({ type: "reasoning", text: "nestedthought" });
    const folded = foldResumeEvents(live);
    expect(folded.content?.map((p) => p.type)).toEqual(parts.map((p) => p.type));
    const reasoningParts = (content: Readonly<typeof parts>) => content.filter((p) => p.type === "reasoning");
    expect(reasoningParts(folded.content ?? [])).toEqual(reasoningParts(parts));
    expect(folded.content?.filter((p) => p.type === "reasoning").map((p) => p.text)).toContain("secondthought");
    for (const format of ["json", "md"]) {
      const exported = await harness.app.request(`/api/threads/${threadId}/export?format=${format}`, { headers: { ...asUser(userId) } });
      expect(await exported.text()).not.toMatch(/secretthought|nestedthought|secondthought|unfinishedthought/);
    }
    const search = await harness.app.request("/api/search?q=secretthought", { headers: { ...asUser(userId) } });
    expect(await search.json()).toEqual({ results: [], nextCursor: null });
    const stranger = await seedActor(harness.db);
    cleanup.push(() => deleteUsersByIds(harness.db, [stranger]).then(() => {}));
    const forbidden = await getMessages(harness.app, { userId: stranger, threadId });
    expect(forbidden.status).toBe(404);
    expect(await forbidden.json()).toEqual({ error: "not_found" });
    if (!remote) {
      const quiet: AgentRuntime = { async run(input, emit) {
        expect(input.messages.some((m) => /thought/.test(m.text))).toBe(false);
        await emit({ type: "RUN_FINISHED", threadId: input.threadId, runId: input.runId } as BaseEvent);
      } };
      const next = createAgentHarness({ runtime: quiet });
      cleanup.push(() => next.close());
      await readSseEvents(await postRun(next.app, { userId, body: runBody({ threadId, messages: [{ id: crypto.randomUUID(), role: "user", content: "next" }] }) }));
      expect(transcriptRoles[0]).toEqual(["user"]);
    } else {
      emulator!.respondWith({ kind: "replay", frames: [{ type: "RUN_STARTED", threadId: "t", runId: "r" }, { type: "RUN_FINISHED", threadId: "t", runId: "r" }] });
      await readSseEvents(await postRun(harness.app, { userId, botId, body: runBody({ threadId, messages: [{ id: crypto.randomUUID(), role: "user", content: "next" }] }) }));
      expect(JSON.stringify(emulator!.requests[1]?.body?.messages)).not.toMatch(/thought|"role":"reasoning"/);
    }
  });
});

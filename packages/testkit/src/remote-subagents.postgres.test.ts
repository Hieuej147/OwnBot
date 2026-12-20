import { asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { ThreadHistoryResponse } from "@ownbot/contracts";
import { compareProjection } from "@ownbot/core";
import { deleteUsersByIds, events, loadMessages } from "@ownbot/db";
import { parseRemoteAgentSettings } from "@ownbot/runner/env.ts";
import { createSnapshotNormalizer } from "@ownbot/client-core";
import { toThreadMessages } from "@ownbot/client-core";
import { type AgUiEmulator, startAgUiEmulator } from "./agui-emulator.ts";
import { REMOTE_FIXTURES } from "./agui-remote-fixtures.ts";
import { type AgentHarness, createAgentHarness, getMessages, postRun, readSseEvents, runBody, seedActor, asUser } from "./harness.ts";

/**
 * A remote run with subagents. The messages API returns what a
 * reload needs to nest them as the live client does (subagentRunId on what a subagent wrote, the
 * subagents on the message holding their `task` calls); the log projects to the stored rows; the
 * next run's transcript leaves the subagents' messages out.
 */

const enabled = process.env.VERIFY_DATABASE === "1";

interface MessageJson {
  id: string;
  role: string;
  content: string;
  subagentRunId?: string;
  subagents?: unknown[];
  toolCalls?: Array<{ id: string }>;
}

describe.skipIf(!enabled)("remote subagents: reload and transcript (Postgres, emulator)", () => {
  let emulator: AgUiEmulator;
  let harness: AgentHarness;
  const actors: string[] = [];

  beforeAll(async () => {
    emulator = await startAgUiEmulator();
    harness = createAgentHarness({
      remoteAgents: parseRemoteAgentSettings({ REMOTE_AGENT_PRIVATE_ORIGINS: emulator.origin }),
    });
  });

  afterAll(async () => {
    await harness?.close();
    await emulator?.stop();
    if (harness) await deleteUsersByIds(harness.db, actors).catch(() => {});
  });

  async function played(name: string) {
    const fixture = REMOTE_FIXTURES.find((entry) => entry.name === name)!;
    const userId = await seedActor(harness.db);
    actors.push(userId);
    const created = await harness.app.request("/api/bots", {
      method: "POST",
      headers: { "content-type": "application/json", ...asUser(userId) },
      body: JSON.stringify({ name: "Remote", runtime: { kind: "agui_remote", endpointUrl: emulator.url } }),
    });
    const botId = ((await created.json()) as { bot: { id: string } }).bot.id;
    const threadId = crypto.randomUUID();
    emulator.respondWith({ kind: "replay", frames: fixture.frames });
    const response = await postRun(harness.app, {
      userId,
      botId,
      body: runBody({ threadId, messages: [{ id: fixture.userMessage.id, role: "user", content: fixture.userMessage.content }] }),
    });
    const frames = await readSseEvents(response);
    expect(frames.at(-1)).toMatchObject({ type: "RUN_FINISHED" });
    const { messages } = (await (await getMessages(harness.app, { userId, threadId })).json()) as { messages: MessageJson[] };
    return { userId, botId, threadId, frames, messages: new Map(messages.map((message) => [message.id, message])) };
  }

  test("langgraph-subagent: the reload nests the subagent under its task call", async () => {
    const { userId, threadId, frames, messages } = await played("langgraph-subagent");
    const normalize = createSnapshotNormalizer([{ id: "lgs-user-1" }]);
    const liveFrames = frames.flatMap(normalize);
    const parentCall = liveFrames.findIndex((frame) => frame.type === "TOOL_CALL_START" && "toolCallId" in frame && frame.toolCallId === "lgs-task-1");
    const subagentStart = liveFrames.findIndex((frame) => frame.type === "SUBAGENT_STARTED");
    expect(parentCall).toBeGreaterThan(-1);
    expect(subagentStart).toBeGreaterThan(parentCall);
    expect(liveFrames.some((frame) => frame.type === "MESSAGES_SNAPSHOT")).toBe(false);
    expect(liveFrames.filter((frame) => frame.type === "TOOL_CALL_START" && "toolCallId" in frame && frame.toolCallId === "lgs-task-1")).toHaveLength(1);
    const noCursor = await readSseEvents(await harness.app.request(`/api/threads/${threadId}/events`, { headers: { ...asUser(userId) } }));
    expect(noCursor).toHaveLength(1);
    expect(noCursor[0]?.type).toBe("MESSAGES_SNAPSHOT");
    const history = (await (await getMessages(harness.app, { userId, threadId })).json()) as ThreadHistoryResponse;
    const tree = toThreadMessages(history.messages, history.headId);
    const holder = tree.messages.find((entry) => entry.message.id === "lgs-ai-1")?.message;
    const task = holder?.role === "assistant" ? holder.content.find((part) => part.type === "tool-call" && part.toolCallId === "lgs-task-1") : undefined;
    expect(task?.type === "tool-call" ? task.messages : undefined).toHaveLength(1);
    expect(tree.messages.some((entry) => entry.message.id === "lgs-sub-ai-1")).toBe(false);
    const [started] = await harness.db.select({ seq: events.seq }).from(events).where(eq(events.threadId, threadId)).orderBy(asc(events.seq)).limit(1);
    const withCursor = await readSseEvents(await harness.app.request(`/api/threads/${threadId}/events?after=${started!.seq}`, { headers: { ...asUser(userId) } }));
    expect(withCursor.some((frame) => frame.type === "SUBAGENT_STARTED")).toBe(true);
    expect(messages.get("lgs-ai-1")).toMatchObject({
      toolCalls: [{ id: "lgs-task-1" }],
      subagents: [{ subagentRunId: "tools:lgs-sub-1", name: "researcher", parentToolCallId: "lgs-task-1", status: "completed", result: "Rẻ nhất 1.200.000đ" }],
    });
    expect(messages.get("lgs-ai-1")?.subagentRunId).toBeUndefined();
    expect(messages.get("lgs-sub-ai-1")).toMatchObject({ role: "assistant", toolCalls: [{ id: "lgs-sub-call-1" }], subagentRunId: "tools:lgs-sub-1" });
    expect(messages.get("lgs-sub-call-1")).toMatchObject({ role: "tool", subagentRunId: "tools:lgs-sub-1" });
    expect(messages.get("lgs-sub-ai-2")).toMatchObject({ content: "Rẻ nhất", subagentRunId: "tools:lgs-sub-1" });
    // The task's result and the answer are the parent's; the streamed answer held only its first
    // piece, the final snapshot the whole of it.
    expect(messages.get("lgs-task-1")?.subagentRunId).toBeUndefined();
    expect(messages.get("lgs-ai-2")).toMatchObject({ content: "Vé rẻ nhất 1,2 triệu." });
    expect(messages.get("lgs-ai-2")?.subagentRunId).toBeUndefined();
  });

  test("a later run cannot reopen a completed subagent without its approval provenance", async () => {
    const { userId, botId, threadId } = await played("langgraph-subagent");
    emulator.respondWith({ kind: "replay", frames: [
      { type: "RUN_STARTED", threadId: "t", runId: "r" },
      { type: "SUBAGENT_STARTED", subagentRunId: "tools:lgs-sub-1", name: "researcher", parentToolCallId: "lgs-task-1" },
      { type: "RUN_FINISHED", threadId: "t", runId: "r" },
    ] });
    const frames = await readSseEvents(await postRun(harness.app, {
      userId, botId,
      body: runBody({ threadId, messages: [{ id: crypto.randomUUID(), role: "user", content: "Again" }] }),
    }));
    expect(frames.at(-1)).toMatchObject({ type: "RUN_ERROR", code: "remote" });
  });

  test("parallel-subagents: two lanes stay apart, each listed with how it ended", async () => {
    const { messages } = await played("parallel-subagents");
    expect(messages.get("par-ai-1")?.subagents).toEqual([
      { subagentRunId: "par-sub-a", name: "researcher", parentToolCallId: "par-task-a", status: "completed" },
      { subagentRunId: "par-sub-b", name: "researcher", parentToolCallId: "par-task-b", status: "failed" },
    ]);
    expect(messages.get("par-sub-a-ai")).toMatchObject({ content: "A1 A2 A3", subagentRunId: "par-sub-a" });
    expect(messages.get("par-sub-b-ai")).toMatchObject({ content: "B1 B2 B3", subagentRunId: "par-sub-b" });
  });

  test.each(["langgraph-subagent", "parallel-subagents"])("%s: the log projects exactly to the stored rows", async (name) => {
    const { userId, threadId } = await played(name);
    const log = await harness.db.select().from(events).where(eq(events.threadId, threadId)).orderBy(asc(events.seq));
    const rows = await loadMessages(harness.db, { threadId, userId });
    const comparison = compareProjection(log, rows);
    expect(comparison.problems).toEqual([]);
    expect(comparison.compared).toBe(rows.length);
  });

  test("the next run's transcript leaves out what the subagent wrote", async () => {
    const { userId, botId, threadId, messages } = await played("langgraph-subagent");
    emulator.respondWith({ kind: "replay", frames: REMOTE_FIXTURES.find((entry) => entry.name === "agui-1.0")!.frames });
    const response = await postRun(harness.app, {
      userId,
      botId,
      body: runBody({ threadId, messages: [{ id: crypto.randomUUID(), role: "user", content: "Cảm ơn" }] }),
    });
    await readSseEvents(response);
    const sent = (emulator.requests.at(-1)!.body?.messages as Array<{ id: string }>).map((message) => message.id);
    // The task's one result: the streamed one; the snapshot listed it again under another id.
    expect(sent).toEqual(["lgs-user-1", "lgs-ai-1", "lgs-task-1", "lgs-ai-2", sent.at(-1)]);
    for (const [id, message] of messages) if (message.subagentRunId) expect(sent).not.toContain(id);
  });
});

import { createHash } from "node:crypto";
import type { BaseEvent } from "@ag-ui/core";
import { verifyEvents } from "@ag-ui/client";
import { asc, eq } from "drizzle-orm";
import { from, lastValueFrom, toArray } from "rxjs";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { compareProjection } from "@ownbot/core";
import { deleteUsersByIds, events, loadMessages } from "@ownbot/db";
import { captureLogs } from "@ownbot/runner/logging/memory-sink.ts";
import { parseRemoteAgentSettings } from "@ownbot/runner/env.ts";
import { type AgUiEmulator, startAgUiEmulator } from "./agui-emulator.ts";
import { type AgentHarness, createAgentHarness, getMessages, postRun, readSseEvents, runBody, seedActor, asUser } from "./harness.ts";

/**
 * One result per tool call of a remote run: ag-ui-langgraph streams a call's result under the
 * call's id, then lists it again in its final MESSAGES_SNAPSHOT under another id (recorded
 * 2026-10-25 from apps/agent-langgraph). The first result is kept, whichever way it came; a later
 * one in another message is dropped and logged (remote.duplicate_tool_result).
 */

const enabled = process.env.VERIFY_DATABASE === "1";

interface MessageJson {
  id: string;
  role: string;
  content: string;
  toolCallId?: string;
}

const call = (toolCallId: string) => [
  { type: "TOOL_CALL_START", toolCallId, toolCallName: "count_words", parentMessageId: "dup-ai-1" },
  { type: "TOOL_CALL_ARGS", toolCallId, delta: '{"text":"a b"}' },
  { type: "TOOL_CALL_END", toolCallId },
];
const assistantWithCall = (toolCallId: string) => ({
  id: "dup-ai-1",
  role: "assistant",
  content: "",
  toolCalls: [{ id: toolCallId, type: "function", function: { name: "count_words", arguments: '{"text":"a b"}' } }],
});
const snapshot = (...messages: object[]) => ({ type: "MESSAGES_SNAPSHOT", messages });
const reply = [
  { type: "TEXT_MESSAGE_START", messageId: "dup-ai-2", role: "assistant" },
  { type: "TEXT_MESSAGE_CONTENT", messageId: "dup-ai-2", delta: "Hai từ." },
  { type: "TEXT_MESSAGE_END", messageId: "dup-ai-2" },
];

describe.skipIf(!enabled)("remote runs keep one result per tool call (Postgres, emulator)", () => {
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

  /** Plays `frames` as one remote run; its relayed frames, stored messages and duplicate logs. */
  async function played(frames: object[]) {
    const userId = await seedActor(harness.db);
    actors.push(userId);
    const created = await harness.app.request("/api/bots", {
      method: "POST",
      headers: { "content-type": "application/json", ...asUser(userId) },
      body: JSON.stringify({ name: "Remote", runtime: { kind: "agui_remote", endpointUrl: emulator.url } }),
    });
    const botId = ((await created.json()) as { bot: { id: string } }).bot.id;
    const threadId = crypto.randomUUID();
    emulator.respondWith({ kind: "replay", frames: [{ type: "RUN_STARTED", threadId: "t", runId: "r" }, ...frames, { type: "RUN_FINISHED", threadId: "t", runId: "r" }] });
    const logs = captureLogs();
    let relayed: BaseEvent[];
    try {
      const response = await postRun(harness.app, { userId, botId, body: runBody({ threadId, messages: [{ id: crypto.randomUUID(), role: "user", content: "Đếm từ" }] }) });
      relayed = await readSseEvents(response);
    } finally {
      logs.restore();
    }
    await lastValueFrom(from(relayed).pipe(verifyEvents(), toArray()));
    const duplicates = logs.events.filter((entry) => entry.event === "remote.duplicate_tool_result");
    const { messages } = (await (await getMessages(harness.app, { userId, threadId })).json()) as { messages: MessageJson[] };
    const eventLog = await harness.db.select().from(events).where(eq(events.threadId, threadId)).orderBy(asc(events.seq));
    expect(compareProjection(eventLog, await loadMessages(harness.db, { threadId, userId })).problems).toEqual([]);
    return { userId, botId, threadId, relayed, duplicates, messages, results: messages.filter((message) => message.role === "tool") };
  }

  test("streamed first, then listed in the snapshot under another id: the streamed one is kept", async () => {
    const { relayed, duplicates, results, messages, threadId } = await played([
      ...call("dup-call-1"),
      { type: "TOOL_CALL_RESULT", messageId: "dup-call-1", toolCallId: "dup-call-1", content: "2" },
      ...reply,
      snapshot(assistantWithCall("dup-call-1"), { id: "dup-snap-result", role: "tool", toolCallId: "dup-call-1", content: "2" }, { id: "dup-ai-2", role: "assistant", content: "Hai từ." }),
    ]);
    expect(results).toEqual([expect.objectContaining({ id: "dup-call-1", toolCallId: "dup-call-1", content: "2" })]);
    expect(messages.some((message) => message.id === "dup-snap-result")).toBe(false);
    // The client gets the snapshot without the duplicate.
    const relayedSnapshot = relayed.find((frame) => frame.type === "MESSAGES_SNAPSHOT") as unknown as { messages: Array<{ id: string }> };
    expect(relayedSnapshot.messages.map((message) => message.id)).not.toContain("dup-snap-result");
    expect(duplicates).toEqual([
      {
        event: "remote.duplicate_tool_result",
        threadId,
        runId: expect.any(String),
        toolCallIdHash: createHash("sha256").update("dup-call-1").digest("hex").slice(0, 12),
        source: "snapshot",
        sameContent: true,
      },
    ]);
    expect(JSON.stringify(duplicates)).not.toContain("dup-call-1");
  });

  test("listed in a snapshot first, then streamed under another id: the snapshot's is kept, the stream's never relayed", async () => {
    const { relayed, duplicates, results } = await played([
      ...call("dup-call-2"),
      snapshot(assistantWithCall("dup-call-2"), { id: "dup-snap-result", role: "tool", toolCallId: "dup-call-2", content: "2 words" }),
      { type: "TOOL_CALL_RESULT", messageId: "dup-stream-result", toolCallId: "dup-call-2", content: "2" },
      ...reply,
    ]);
    expect(results).toEqual([expect.objectContaining({ id: "dup-snap-result", toolCallId: "dup-call-2", content: "2 words" })]);
    expect(relayed.some((frame) => frame.type === "TOOL_CALL_RESULT")).toBe(false);
    expect(duplicates).toEqual([expect.objectContaining({ source: "stream", sameContent: false })]);
  });

  test("a snapshot listing the call and its result twice keeps the first", async () => {
    const { results, duplicates } = await played([
      snapshot(
        assistantWithCall("dup-call-3"),
        { id: "dup-snap-a", role: "tool", toolCallId: "dup-call-3", content: "2" },
        { id: "dup-snap-b", role: "tool", toolCallId: "dup-call-3", content: "2" },
      ),
      ...reply,
    ]);
    expect(results.map((message) => message.id)).toEqual(["dup-snap-a"]);
    expect(duplicates).toHaveLength(1);
  });

  test("the same result message listed again is not a duplicate: nothing dropped, nothing logged", async () => {
    const { results, duplicates } = await played([
      ...call("dup-call-4"),
      { type: "TOOL_CALL_RESULT", messageId: "dup-result-4", toolCallId: "dup-call-4", content: "2" },
      snapshot(assistantWithCall("dup-call-4"), { id: "dup-result-4", role: "tool", toolCallId: "dup-call-4", content: "2" }),
      ...reply,
    ]);
    expect(results.map((message) => message.id)).toEqual(["dup-result-4"]);
    expect(duplicates).toEqual([]);
  });

  test("the next run's transcript holds the call's one result", async () => {
    const { userId, botId, threadId } = await played([
      ...call("dup-call-5"),
      { type: "TOOL_CALL_RESULT", messageId: "dup-call-5", toolCallId: "dup-call-5", content: "2" },
      ...reply,
      snapshot(assistantWithCall("dup-call-5"), { id: "dup-snap-result", role: "tool", toolCallId: "dup-call-5", content: "2" }),
    ]);
    emulator.respondWith({ kind: "replay", frames: [{ type: "RUN_STARTED", threadId: "t", runId: "r2" }, { type: "RUN_FINISHED", threadId: "t", runId: "r2" }] });
    await readSseEvents(await postRun(harness.app, { userId, botId, body: runBody({ threadId, messages: [{ id: crypto.randomUUID(), role: "user", content: "Cảm ơn" }] }) }));
    const sent = emulator.requests.at(-1)!.body?.messages as Array<{ role: string; toolCallId?: string }>;
    expect(sent.filter((message) => message.role === "tool")).toEqual([expect.objectContaining({ toolCallId: "dup-call-5" })]);
  });
});

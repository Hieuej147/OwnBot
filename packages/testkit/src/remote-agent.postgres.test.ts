import { writeFileSync } from "node:fs";
import type { BaseEvent } from "@ag-ui/core";
import { verifyEvents } from "@ag-ui/client";
import { asc, eq } from "drizzle-orm";
import { from, lastValueFrom, toArray } from "rxjs";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import type { ThreadHistoryResponse } from "@ownbot/contracts";
import { compareProjection } from "@ownbot/core";
import { deleteUsersByIds, events, listAuditEvents, loadMessages, runInterrupts, runs } from "@ownbot/db";
import { parseRemoteAgentSettings } from "@ownbot/runner/env.ts";
import { toThreadMessages } from "@ownbot/client-core";
import { type AgentHarness, createAgentHarness, getMessages, postRun, readSseEvents, runBody, seedActor, asUser } from "./harness.ts";

/**
 * Opt-in (VERIFY_REMOTE_AGENT=1 with VERIFY_DATABASE=1): the sample agent of
 * apps/agent-langgraph, already running (see its README), driven through OwnBot: a plain run, a
 * subagent run and an approval round trip. Its LLM is real, so the checks are about structure, not
 * words. Never part of CI: nothing here starts Python.
 *
 * REMOTE_AGENT_URL (default http://127.0.0.1:8123/) and REMOTE_AGENT_TOKEN (the agent's AGENT_TOKEN).
 */

const enabled = process.env.VERIFY_DATABASE === "1" && process.env.VERIFY_REMOTE_AGENT === "1";
const url = process.env.REMOTE_AGENT_URL ?? "http://127.0.0.1:8123/";

interface MessageJson {
  id: string;
  role: string;
  content: string;
  subagentRunId?: string;
  subagents?: Array<{ subagentRunId: string; name: string; parentToolCallId: string; status: string }>;
  toolCalls?: Array<{ id: string; function: { name: string } }>;
  interrupts?: Array<{ id: string; toolCallId: string; metadata: { ownbot: Record<string, unknown> } }>;
}

type Frame = BaseEvent & Record<string, unknown>;

describe.skipIf(!enabled)("the sample LangGraph agent through OwnBot (live)", () => {
  let harness: AgentHarness;
  let userId: string;
  let botId: string;

  beforeAll(async () => {
    const token = process.env.REMOTE_AGENT_TOKEN;
    if (!token) throw new Error("REMOTE_AGENT_TOKEN must be set");
    const origin = new URL(url).origin;
    harness = createAgentHarness({
      remoteAgents: parseRemoteAgentSettings({
        REMOTE_AGENT_PRIVATE_ORIGINS: origin,
        REMOTE_AGENT_CREDENTIALS: JSON.stringify({ [origin]: { header: "authorization", value: `Bearer ${token}` } }),
      }),
    });
    userId = await seedActor(harness.db);
    const created = await harness.app.request("/api/bots", {
      method: "POST",
      headers: { "content-type": "application/json", ...asUser(userId) },
      body: JSON.stringify({ name: "LangGraph sample", runtime: { kind: "agui_remote", endpointUrl: url } }),
    });
    expect(created.status).toBe(201);
    botId = ((await created.json()) as { bot: { id: string } }).bot.id;
  });

  afterAll(async () => {
    const report = process.env.REMOTE_AGENT_REPORT;
    if (report) writeFileSync(report, JSON.stringify(Object.fromEntries(duplicates), null, 2));
    await harness?.close();
    if (harness && userId) await deleteUsersByIds(harness.db, [userId]).catch(() => {});
  });

  // remote.duplicate_tool_result lines, by thread: whether the agent's snapshot ever carries
  // another result than its stream (written to REMOTE_AGENT_REPORT when set).
  const duplicates = new Map<string, Array<Record<string, unknown>>>();

  /** Posts one run and returns its relayed frames, checked by verifyEvents. */
  async function run(threadId: string, body: { messages?: unknown[]; resume?: unknown[] }): Promise<Frame[]> {
    const print = console.log.bind(console);
    const log = vi.spyOn(console, "log").mockImplementation((line: unknown, ...rest: unknown[]) => {
      const entry = typeof line === "string" && line.startsWith("{") ? (JSON.parse(line) as Record<string, unknown>) : null;
      if (entry?.event === "remote.duplicate_tool_result" && entry.threadId === threadId) {
        duplicates.set(threadId, [...(duplicates.get(threadId) ?? []), { source: entry.source, sameContent: entry.sameContent }]);
      }
      print(line, ...rest);
    });
    try {
      const response = await postRun(harness.app, { userId, botId, body: runBody({ threadId, messages: body.messages ?? [], ...(body.resume ? { resume: body.resume } : {}) }) });
      expect(response.status).toBe(200);
      const frames = (await readSseEvents(response)) as Frame[];
      await lastValueFrom(from(frames).pipe(verifyEvents(), toArray()));
      return frames;
    } finally {
      log.mockRestore();
    }
  }

  const say = (text: string) => ({ messages: [{ id: crypto.randomUUID(), role: "user", content: text }] });

  async function stored(threadId: string): Promise<MessageJson[]> {
    return ((await (await getMessages(harness.app, { userId, threadId })).json()) as { messages: MessageJson[] }).messages;
  }

  async function projectsExactly(threadId: string): Promise<void> {
    const log = await harness.db.select().from(events).where(eq(events.threadId, threadId)).orderBy(asc(events.seq));
    const rows = await loadMessages(harness.db, { threadId, userId });
    const comparison = compareProjection(log, rows);
    expect(comparison.problems).toEqual([]);
  }

  test("a plain run: text relayed, stored, completed", async () => {
    const threadId = crypto.randomUUID();
    const frames = await run(threadId, say("Say hello in one short sentence."));
    expect(frames.at(-1)?.type).toBe("RUN_FINISHED");
    expect(frames.some((frame) => frame.type === "TEXT_MESSAGE_CONTENT")).toBe(true);
    const messages = await stored(threadId);
    expect(messages.at(-1)).toMatchObject({ role: "assistant" });
    expect(messages.at(-1)?.content.length).toBeGreaterThan(0);
    const [row] = await harness.db.select().from(runs).where(eq(runs.threadId, threadId));
    expect(row?.status).toBe("completed");
    await projectsExactly(threadId);
  });

  test("a subagent run: SUBAGENT_* under the task call, nested on reload", async () => {
    const threadId = crypto.randomUUID();
    const frames = await run(threadId, say('How many words are in "the quick brown fox jumps"? Use the word_counter subagent.'));
    expect(frames.at(-1)?.type).toBe("RUN_FINISHED");
    const started = frames.find((frame) => frame.type === "SUBAGENT_STARTED");
    expect(started).toBeDefined();
    const task = frames.find((frame) => frame.type === "TOOL_CALL_START" && frame.toolCallName === "task");
    expect(started?.parentToolCallId).toBe(task?.toolCallId);
    expect(frames.some((frame) => frame.type === "SUBAGENT_FINISHED" && frame.subagentRunId === started?.subagentRunId)).toBe(true);
    // The subagent's own tool call is attributed to it.
    expect(frames.find((frame) => frame.type === "TOOL_CALL_START" && frame.toolCallName === "count_words")?.subagentRunId).toBe(started?.subagentRunId);

    const messages = await stored(threadId);
    const holder = messages.find((message) => message.toolCalls?.some((call) => call.id === task?.toolCallId));
    expect(holder?.subagents).toEqual([
      { subagentRunId: started?.subagentRunId, name: "word_counter", parentToolCallId: task?.toolCallId, status: "completed" },
    ]);
    expect(messages.filter((message) => message.subagentRunId === started?.subagentRunId).length).toBeGreaterThan(0);
    const taskResults = messages.filter((message) => message.role === "tool" && (message as MessageJson & { toolCallId?: string }).toolCallId === task?.toolCallId);
    expect(taskResults).toHaveLength(1);
    // ag-ui-langgraph lists the task's result again in its final snapshot, under another id.
    expect(duplicates.get(threadId)?.length).toBeGreaterThan(0);
    await projectsExactly(threadId);
  });

  test("an approval round trip: the agent's interrupt becomes OwnBot's, the answer reaches the agent", async () => {
    const threadId = crypto.randomUUID();
    const asked = await run(threadId, say('Delete my note titled "groceries".'));
    const finished = asked.at(-1) as Frame & { outcome?: { type: string; interrupts: Array<{ id: string; toolCallId: string; metadata: { ownbot: Record<string, unknown> } }> } };
    expect(finished.outcome?.type).toBe("interrupt");
    const interrupt = finished.outcome!.interrupts[0]!;
    expect(interrupt.metadata.ownbot).toMatchObject({ kind: "remote_approval", toolName: "delete_note", toolCallId: interrupt.toolCallId });
    const [row] = await harness.db.select().from(runInterrupts).where(eq(runInterrupts.id, interrupt.id));
    expect(row).toMatchObject({ kind: "remote_approval", origin: "remote", status: "pending" });

    const answered = await run(threadId, { resume: [{ interruptId: interrupt.id, status: "resolved", payload: { approved: true } }] });
    expect(answered.at(-1)?.type).toBe("RUN_FINISHED");
    const result = answered.find((frame) => frame.type === "TOOL_CALL_RESULT" && frame.toolCallId === interrupt.toolCallId);
    expect(String(result?.content)).toContain("Deleted the note");
    // One result per call, however often the agent lists it.
    const results = (await stored(threadId)).filter((message) => message.role === "tool");
    expect(results.map((message) => (message as MessageJson & { toolCallId?: string }).toolCallId)).toEqual([interrupt.toolCallId]);
    expect(duplicates.get(threadId)?.length).toBeGreaterThan(0);

    const runRows = await harness.db.select().from(runs).where(eq(runs.threadId, threadId)).orderBy(runs.createdAt);
    expect(runRows.map((entry) => entry.status)).toEqual(["completed", "completed"]);
    const trail = await listAuditEvents(harness.db, { userId, run: { threadId, runId: runRows[0]!.id } });
    expect(trail.map((event) => event.eventType)).toContain("action.approved");
    await projectsExactly(threadId);
  });

  test("a subagent approval resumes the nested call and completes its parent task", async () => {
    const threadId = crypto.randomUUID();
    const asked = await run(threadId, say('Use the note_cleaner subagent to delete my note titled "groceries".'));
    const finished = asked.at(-1) as Frame & { outcome?: { type: string; interrupts: Array<{ id: string; toolCallId: string; metadata: { ownbot: Record<string, unknown> } }> } };
    expect(finished.outcome?.type).toBe("interrupt");
    const interrupt = finished.outcome!.interrupts[0]!;
    const subagentRunId = interrupt.metadata.ownbot.subagentRunId;
    expect(typeof subagentRunId).toBe("string");
    expect(interrupt.metadata.ownbot).toMatchObject({ kind: "remote_approval", toolName: "delete_note" });
    const waiting = (await (await getMessages(harness.app, { userId, threadId })).json()) as ThreadHistoryResponse;
    const waitingTree = toThreadMessages(waiting.messages, waiting.headId);
    const parent = waitingTree.messages.flatMap((entry) => entry.message.role === "assistant" ? entry.message.content : [])
      .find((part) => part.type === "tool-call" && part.messages?.some((message) => message.id === subagentRunId));
    expect(parent?.type).toBe("tool-call");
    const nested = parent?.type === "tool-call" ? parent.messages?.[0] : undefined;
    const gated = nested?.role === "assistant" ? nested.content.find((part) => part.type === "tool-call" && part.toolCallId === interrupt.toolCallId) : undefined;
    expect(gated?.type === "tool-call" ? gated.approval?.id : undefined).toBe(interrupt.id);

    const answered = await run(threadId, { resume: [{ interruptId: interrupt.id, status: "resolved", payload: { approved: true } }] });
    expect(answered.at(-1)?.type).toBe("RUN_FINISHED");
    const completed = (await (await getMessages(harness.app, { userId, threadId })).json()) as ThreadHistoryResponse;
    expect(completed.messages.filter((message) => message.role === "tool" && message.toolCallId === interrupt.toolCallId)).toHaveLength(1);
    const completedTree = toThreadMessages(completed.messages, completed.headId);
    const completedParent = completedTree.messages.flatMap((entry) => entry.message.role === "assistant" ? entry.message.content : [])
      .find((part) => part.type === "tool-call" && part.messages?.some((message) => message.id === subagentRunId));
    const completedNested = completedParent?.type === "tool-call" ? completedParent.messages?.[0] : undefined;
    expect(completedNested?.status).toMatchObject({ type: "complete" });
    expect(completedTree.messages.some((entry) => entry.message.id === nested?.id)).toBe(false);
    await projectsExactly(threadId);
  });
});

import type { BaseEvent } from "@ag-ui/core";
import { verifyEvents } from "@ag-ui/client";
import { and, asc, eq, sql } from "drizzle-orm";
import { from, lastValueFrom, toArray } from "rxjs";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { deleteUsersByIds, events, getLatestRunForThread, listAuditEvents, loadMessages, runInterrupts, runs } from "@ownbot/db";
import { compareProjection } from "@ownbot/core";
import { REMOTE_RUN_ERROR_MESSAGE, type ThreadHistoryResponse } from "@ownbot/contracts";
import { parseRemoteAgentSettings } from "@ownbot/runner/env.ts";
import { remoteThreadId } from "@ownbot/runner/executor/remote-runtime.ts";
import { createSnapshotNormalizer } from "@ownbot/client-core";
import { toThreadMessages } from "@ownbot/client-core";
import { type AgUiEmulator, startAgUiEmulator } from "./agui-emulator.ts";
import { LANGGRAPH_HITL, recordedAntigravityRun } from "./agui-remote-fixtures.ts";
import { type AgentHarness, createAgentHarness, getMessages, postRun, readSseEvents, runBody, seedActor, asUser } from "./harness.ts";

/**
 * An external agent's own tool approval. The run waits with OwnBot's
 * interrupt (the agent's id stays on the server), the client answers it as any approval, and the
 * next run forwards the answer to the agent under the agent's id; expired, foreign and unknown
 * answers are refused before anything is dialled.
 */

const enabled = process.env.VERIFY_DATABASE === "1";

const APPROVAL_SCHEMA = { type: "object", properties: { approved: { type: "boolean" }, reason: { type: "string" } }, required: ["approved"] };

/** The agent calls delete_file and stops to ask (AG-UI tool-call approval). Hand-built. */
const asking = (agentInterruptId: string) => [
  { type: "RUN_STARTED", threadId: "t", runId: "r" },
  { type: "TEXT_MESSAGE_START", messageId: "hitl-ai-1", role: "assistant" },
  { type: "TEXT_MESSAGE_CONTENT", messageId: "hitl-ai-1", delta: "I will delete it." },
  { type: "TEXT_MESSAGE_END", messageId: "hitl-ai-1" },
  { type: "TOOL_CALL_START", toolCallId: "hitl-call-1", toolCallName: "delete_file", parentMessageId: "hitl-ai-1" },
  { type: "TOOL_CALL_ARGS", toolCallId: "hitl-call-1", delta: '{"path":"/tmp/x"}' },
  { type: "TOOL_CALL_END", toolCallId: "hitl-call-1" },
  {
    type: "RUN_FINISHED",
    threadId: "t",
    runId: "r",
    outcome: {
      type: "interrupt",
      interrupts: [{ id: agentInterruptId, reason: "tool_call", toolCallId: "hitl-call-1", message: "Delete /tmp/x? (agent text)", responseSchema: APPROVAL_SCHEMA }],
    },
  },
];

/** After the answer: the agent's result for its call, then its words. */
const answered = [
  { type: "RUN_STARTED", threadId: "t", runId: "r2" },
  { type: "TOOL_CALL_RESULT", messageId: "hitl-result-1", toolCallId: "hitl-call-1", content: "deleted" },
  { type: "TEXT_MESSAGE_START", messageId: "hitl-ai-2", role: "assistant" },
  { type: "TEXT_MESSAGE_CONTENT", messageId: "hitl-ai-2", delta: "Done." },
  { type: "TEXT_MESSAGE_END", messageId: "hitl-ai-2" },
  { type: "RUN_FINISHED", threadId: "t", runId: "r2" },
];

interface Interrupt {
  id: string;
  reason: string;
  toolCallId: string;
  message: string;
  responseSchema: unknown;
  metadata: { ownbot: Record<string, unknown> };
}

describe.skipIf(!enabled)("remote HITL (Postgres, emulator)", () => {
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

  async function remoteBot(userId: string): Promise<string> {
    const response = await harness.app.request("/api/bots", {
      method: "POST",
      headers: { "content-type": "application/json", ...asUser(userId) },
      body: JSON.stringify({ name: "Remote", runtime: { kind: "agui_remote", endpointUrl: emulator.url } }),
    });
    return ((await response.json()) as { bot: { id: string } }).bot.id;
  }

  /** A thread whose remote run waits for the agent's approval; returns OwnBot's interrupt. */
  async function waiting(agentInterruptId = `agent-${crypto.randomUUID()}`) {
    const userId = await seedActor(harness.db);
    actors.push(userId);
    const botId = await remoteBot(userId);
    const threadId = crypto.randomUUID();
    emulator.respondWith({ kind: "replay", frames: asking(agentInterruptId) });
    const response = await postRun(harness.app, {
      userId,
      botId,
      body: runBody({ threadId, messages: [{ id: crypto.randomUUID(), role: "user", content: "Xoá /tmp/x" }] }),
    });
    const frames = await readSseEvents(response);
    await lastValueFrom(from(frames).pipe(verifyEvents(), toArray()));
    const finished = frames.at(-1) as BaseEvent & { outcome?: { type: string; interrupts: Interrupt[] } };
    expect(finished.outcome?.type).toBe("interrupt");
    return { userId, botId, threadId, agentInterruptId, interrupt: finished.outcome!.interrupts[0]!, frames };
  }

  const resume = (input: { userId: string; botId: string; threadId: string; entries: unknown[] }) =>
    postRun(harness.app, { userId: input.userId, botId: input.botId, body: runBody({ threadId: input.threadId, messages: [], resume: input.entries }) });

  test("the agent's approval becomes OwnBot's: asked like any approval, its id never sent to the client", async () => {
    const { userId, botId, threadId, agentInterruptId, interrupt, frames } = await waiting();
    expect(interrupt.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(interrupt).toMatchObject({
      reason: "tool_call",
      toolCallId: "hitl-call-1",
      message: "Allow the agent to run delete_file?",
      responseSchema: APPROVAL_SCHEMA,
      metadata: { ownbot: { kind: "remote_approval", botId, threadId, toolCallId: "hitl-call-1", toolName: "delete_file" } },
    });
    expect(JSON.stringify(frames)).not.toContain(agentInterruptId);
    expect(JSON.stringify(frames)).not.toContain("agent text");
    expect((await getLatestRunForThread(harness.db, { threadId }))?.status).toBe("waiting_input");

    const [row] = await harness.db.select().from(runInterrupts).where(eq(runInterrupts.id, interrupt.id));
    expect(row).toMatchObject({ kind: "remote_approval", origin: "remote", remoteInterruptId: agentInterruptId, effectId: null, anchorMessageId: "hitl-ai-1", status: "pending" });

    // A reload serves the same interrupt on the message holding the call.
    const { messages } = (await (await getMessages(harness.app, { userId, threadId })).json()) as { messages: Array<{ id: string; interrupts?: Interrupt[] }> };
    expect(messages.find((message) => message.id === "hitl-ai-1")?.interrupts).toEqual([interrupt]);
    expect(JSON.stringify(messages)).not.toContain(agentInterruptId);
  });

  test.each([
    { name: "approved with a reason", entry: { status: "resolved", payload: { approved: true, reason: "ok, xoá đi" } }, decision: "approved" },
    { name: "rejected", entry: { status: "resolved", payload: { approved: false } }, decision: "rejected" },
    { name: "cancelled", entry: { status: "cancelled" }, decision: null },
  ])("$name: forwarded under the agent's id to the same remote thread; the waiting run settles", async ({ entry, decision }) => {
    const { userId, botId, threadId, agentInterruptId, interrupt } = await waiting();
    emulator.respondWith({ kind: "replay", frames: answered });
    const response = await resume({ userId, botId, threadId, entries: [{ interruptId: interrupt.id, ...entry }] });
    expect(response.status).toBe(200);
    const frames = await readSseEvents(response);
    expect(frames.at(-1)).toMatchObject({ type: "RUN_FINISHED" });

    const request = emulator.requests.at(-1)!;
    expect(request.validInput).toBe(true);
    expect(request.body?.threadId).toBe(remoteThreadId(botId, threadId));
    expect(request.body?.resume).toEqual([{ interruptId: agentInterruptId, ...entry }]);
    // The transcript the agent gets holds its call: the answer is about something it said.
    const sent = request.body?.messages as Array<{ id: string; toolCalls?: Array<{ id: string }> }>;
    expect(sent.find((message) => message.id === "hitl-ai-1")?.toolCalls?.map((call) => call.id)).toEqual(["hitl-call-1"]);

    const [row] = await harness.db.select().from(runInterrupts).where(eq(runInterrupts.id, interrupt.id));
    expect(row).toMatchObject({ status: decision ? "resolved" : "cancelled", decision });
    const statuses = await harness.db.select({ id: runs.id, status: runs.status }).from(runs).where(eq(runs.threadId, threadId)).orderBy(runs.createdAt);
    expect(statuses.map((entry) => entry.status)).toEqual([decision ? "completed" : "cancelled", "completed"]);

    // The answer is in the trail of the run that asked, like a local approval, pointing at its dial.
    const [asked, resumed] = statuses;
    const trail = await listAuditEvents(harness.db, { userId, run: { threadId, runId: asked!.id } });
    const dialled = trail.find((event) => event.eventType === "action.decided")!;
    expect(dialled).toMatchObject({ action: "remote_agent", decision: "allow", toolCallId: null });
    const answers = trail.filter((event) => event.eventType !== "action.decided");
    if (decision === null) expect(answers).toEqual([]);
    else
      expect(answers).toEqual([
        expect.objectContaining({
          eventType: decision === "approved" ? "action.approved" : "action.rejected",
          initiatorKind: "person",
          decision: decision === "approved" ? "allow" : "deny",
          decisionSource: "approval",
          carriedOut: false,
          decidedEventId: dialled.id,
          toolCallId: "hitl-call-1",
          action: "remote_agent",
          intent: "fetch",
          target: dialled.target,
        }),
      ]);
    // The resumed run only dials.
    const next = await listAuditEvents(harness.db, { userId, run: { threadId, runId: resumed!.id } });
    expect(next.map((event) => [event.eventType, event.action])).toEqual([["action.decided", "remote_agent"]]);
    // The agent's result for its own call is kept.
    const { messages } = (await (await getMessages(harness.app, { userId, threadId })).json()) as { messages: Array<{ id: string; content: string }> };
    expect(messages.find((message) => message.id === "hitl-result-1")?.content).toBe("deleted");
  });

  test("the recorded Antigravity rejection completes the resumed run without an error", async () => {
    const { userId, botId, threadId, interrupt } = await waiting();
    emulator.respondWith({ kind: "replay", frames: recordedAntigravityRun("reject").frames });
    const response = await resume({ userId, botId, threadId, entries: [{ interruptId: interrupt.id, status: "resolved", payload: { approved: false, reason: "Keep it." } }] });
    expect(response.status).toBe(200);
    const frames = await readSseEvents(response);
    expect(frames.at(-1)).toMatchObject({ type: "RUN_FINISHED", outcome: { type: "success" } });
    expect(frames.some((frame) => frame.type === "RUN_ERROR")).toBe(false);
    const [row] = await harness.db.select().from(runInterrupts).where(eq(runInterrupts.id, interrupt.id));
    expect(row).toMatchObject({ status: "resolved", decision: "rejected" });
    const statuses = await harness.db.select({ status: runs.status }).from(runs).where(eq(runs.threadId, threadId)).orderBy(runs.createdAt);
    expect(statuses.map((entry) => entry.status)).toEqual(["completed", "completed"]);
  });

  test("the answered call keeps one result when the agent lists it again in its snapshot", async () => {
    const { userId, botId, threadId, interrupt } = await waiting();
    emulator.respondWith({
      kind: "replay",
      frames: [
        ...answered.slice(0, -1),
        {
          type: "MESSAGES_SNAPSHOT",
          messages: [
            { id: "hitl-result-snap", role: "tool", toolCallId: "hitl-call-1", content: "deleted" },
            { id: "hitl-ai-2", role: "assistant", content: "Done." },
          ],
        },
        answered.at(-1)!,
      ],
    });
    const response = await resume({ userId, botId, threadId, entries: [{ interruptId: interrupt.id, status: "resolved", payload: { approved: true } }] });
    expect((await readSseEvents(response)).at(-1)).toMatchObject({ type: "RUN_FINISHED" });
    const { messages } = (await (await getMessages(harness.app, { userId, threadId })).json()) as { messages: Array<{ id: string; role: string }> };
    expect(messages.filter((message) => message.role === "tool").map((message) => message.id)).toEqual(["hitl-result-1"]);
  });

  test("refused before anything is dialled: expired, unknown (the agent's own id), another user's thread", async () => {
    const { userId, botId, threadId, agentInterruptId, interrupt } = await waiting();
    const before = emulator.requests.length;

    const unknown = await resume({ userId, botId, threadId, entries: [{ interruptId: agentInterruptId, status: "resolved", payload: { approved: true } }] });
    expect(unknown.status).toBe(400);
    expect(await unknown.json()).toEqual({ error: "unknown_interrupt" });

    const stranger = await seedActor(harness.db);
    actors.push(stranger);
    const strangerBot = await remoteBot(stranger);
    const foreign = await resume({ userId: stranger, botId: strangerBot, threadId, entries: [{ interruptId: interrupt.id, status: "resolved", payload: { approved: true } }] });
    expect(foreign.status).toBe(404);

    await harness.db
      .update(runInterrupts)
      .set({ expiresAt: sql`now() - interval '1 minute'` })
      .where(and(eq(runInterrupts.id, interrupt.id), eq(runInterrupts.threadId, threadId)));
    const expired = await resume({ userId, botId, threadId, entries: [{ interruptId: interrupt.id, status: "resolved", payload: { approved: true } }] });
    expect(expired.status).toBe(409);
    expect(await expired.json()).toEqual({ error: "interrupt_expired" });

    expect(emulator.requests.length).toBe(before);
    const [row] = await harness.db.select().from(runInterrupts).where(eq(runInterrupts.id, interrupt.id));
    expect(row?.status).toBe("expired");
  });

  describe("langgraph-hitl: a call announced only in a snapshot (recorded shape)", () => {
    /** The fixture with its call id replaced, so threads of one test can tell their calls apart. */
    const withCall = (frames: readonly object[], toolCallId: string) =>
      JSON.parse(JSON.stringify(frames).replaceAll(LANGGRAPH_HITL.toolCallId, toolCallId)) as object[];

    async function asked(input: { userId: string; botId: string; threadId: string; toolCallId: string; frames?: object[] }) {
      emulator.respondWith({ kind: "replay", frames: input.frames ?? withCall(LANGGRAPH_HITL.asking, input.toolCallId) });
      const response = await postRun(harness.app, {
        userId: input.userId,
        botId: input.botId,
        body: runBody({ threadId: input.threadId, messages: [{ id: LANGGRAPH_HITL.userMessage.id, role: "user", content: LANGGRAPH_HITL.userMessage.content }] }),
      });
      const frames = await readSseEvents(response);
      await lastValueFrom(from(frames).pipe(verifyEvents(), toArray()));
      return frames as Array<BaseEvent & Record<string, unknown>>;
    }

    async function setUp() {
      const userId = await seedActor(harness.db);
      actors.push(userId);
      return { userId, botId: await remoteBot(userId), threadId: crypto.randomUUID() };
    }

    const interruptOf = (frames: Array<BaseEvent & Record<string, unknown>>) =>
      (frames.at(-1) as { outcome?: { type: string; interrupts: Interrupt[] } }).outcome;

    test("asked about like a streamed call; the answer's re-sent call is a no-op and its result attaches to it", async () => {
      const at = await setUp();
      const toolCallId = `lgh-${crypto.randomUUID()}`;
      const askingFrames = await asked({ ...at, toolCallId });
      const outcome = interruptOf(askingFrames);
      const normalize = createSnapshotNormalizer([{ id: LANGGRAPH_HITL.userMessage.id }]);
      const liveFrames = askingFrames.flatMap(normalize);
      expect(liveFrames.some((frame) => frame.type === "MESSAGES_SNAPSHOT")).toBe(false);
      expect(liveFrames).toContainEqual(expect.objectContaining({
        type: "TOOL_CALL_START",
        toolCallId,
        toolCallName: "delete_note",
        parentMessageId: "lgh-ai-1",
      }));
      expect(outcome?.type).toBe("interrupt");
      const interrupt = outcome!.interrupts[0]!;
      expect(interrupt.metadata.ownbot).toMatchObject({ kind: "remote_approval", toolCallId, toolName: "delete_note" });
      const [row] = await harness.db.select().from(runInterrupts).where(eq(runInterrupts.id, interrupt.id));
      expect(row).toMatchObject({ status: "pending", toolCallId, anchorMessageId: "lgh-ai-1" });

      emulator.respondWith({ kind: "replay", frames: withCall(LANGGRAPH_HITL.answered, toolCallId) });
      const response = await resume({ ...at, entries: [{ interruptId: interrupt.id, status: "resolved", payload: { approved: true } }] });
      const frames = await readSseEvents(response);
      expect(frames.at(-1)).toMatchObject({ type: "RUN_FINISHED" });
      // The re-sent START/ARGS/END never reach the client; the result does, about the original call.
      expect(frames.filter((frame) => frame.type.startsWith("TOOL_CALL_") && frame.type !== "TOOL_CALL_RESULT")).toEqual([]);
      expect(frames.find((frame) => frame.type === "TOOL_CALL_RESULT")).toMatchObject({ toolCallId, content: "Deleted the note 'đi chợ'." });

      const { messages } = (await (await getMessages(harness.app, { userId: at.userId, threadId: at.threadId })).json()) as {
        messages: Array<{ id: string; role: string; content: string; toolCallId?: string; toolCalls?: Array<{ id: string }> }>;
      };
      // One call, on the message the snapshot announced it in; no message opened for the re-sent one.
      expect(messages.flatMap((message) => message.toolCalls ?? []).map((call) => call.id)).toEqual([toolCallId]);
      expect(messages.find((message) => message.id === "lgh-ai-1")?.toolCalls).toEqual([expect.objectContaining({ id: toolCallId })]);
      expect(messages.find((message) => message.id === toolCallId)).toMatchObject({ role: "tool", toolCallId, content: "Deleted the note 'đi chợ'." });
      // The snapshot's second listing of the result (lgh-result-snap) is not kept.
      expect(messages.filter((message) => message.role === "tool").map((message) => message.id)).toEqual([toolCallId]);
    });

    test("the gate drops the snapshot message holding the call: the interrupt fails the run, nothing is asked", async () => {
      const at = await setUp();
      const toolCallId = `lgh-${crypto.randomUUID()}`;
      // The snapshot gives the call's message the id of the user's message: the gate never keeps it.
      const frames = await asked({
        ...at,
        toolCallId,
        frames: JSON.parse(JSON.stringify(withCall(LANGGRAPH_HITL.asking, toolCallId)).replaceAll('"lgh-ai-1"', `"${LANGGRAPH_HITL.userMessage.id}"`)),
      });
      expect(frames.at(-1)).toMatchObject({ type: "RUN_ERROR", code: "remote", message: REMOTE_RUN_ERROR_MESSAGE });
      expect(JSON.stringify(frames)).not.toContain("interrupt");
      expect(await harness.db.select().from(runInterrupts).where(eq(runInterrupts.threadId, at.threadId))).toEqual([]);
      expect((await getLatestRunForThread(harness.db, { threadId: at.threadId }))?.status).toBe("failed");
    });

    test("a resumed run may re-send only the answered call: another call of the thread fails it", async () => {
      const at = await setUp();
      // An earlier run of the thread made a call of its own.
      emulator.respondWith({
        kind: "replay",
        frames: [
          { type: "RUN_STARTED", threadId: "t", runId: "r0" },
          { type: "TOOL_CALL_START", toolCallId: "lgh-old-call", toolCallName: "count_words", parentMessageId: "lgh-old-ai" },
          { type: "TOOL_CALL_ARGS", toolCallId: "lgh-old-call", delta: "{}" },
          { type: "TOOL_CALL_END", toolCallId: "lgh-old-call" },
          { type: "TOOL_CALL_RESULT", messageId: "lgh-old-result", toolCallId: "lgh-old-call", content: "2" },
          { type: "RUN_FINISHED", threadId: "t", runId: "r0" },
        ],
      });
      await readSseEvents(await postRun(harness.app, { userId: at.userId, botId: at.botId, body: runBody({ threadId: at.threadId, messages: [{ id: crypto.randomUUID(), role: "user", content: "Đếm" }] }) }));
      const toolCallId = `lgh-${crypto.randomUUID()}`;
      const interrupt = interruptOf(await asked({ ...at, toolCallId }))!.interrupts[0]!;

      // The answer's run re-sends the earlier call instead of the answered one (with ids of its
      // own, so nothing but the call's id says it is not new).
      emulator.respondWith({
        kind: "replay",
        frames: [
          { type: "RUN_STARTED", threadId: "t", runId: "r2" },
          { type: "TOOL_CALL_START", toolCallId: "lgh-old-call", toolCallName: "count_words", parentMessageId: "lgh-new-ai" },
          { type: "TOOL_CALL_ARGS", toolCallId: "lgh-old-call", delta: "{}" },
          { type: "TOOL_CALL_END", toolCallId: "lgh-old-call" },
          { type: "TOOL_CALL_RESULT", messageId: "lgh-new-result", toolCallId: "lgh-old-call", content: "2" },
          { type: "RUN_FINISHED", threadId: "t", runId: "r2" },
        ],
      });
      const frames = await readSseEvents(await resume({ ...at, entries: [{ interruptId: interrupt.id, status: "resolved", payload: { approved: true } }] }));
      expect(frames.at(-1)).toMatchObject({ type: "RUN_ERROR", code: "remote" });
      expect(frames.some((frame) => frame.type === "TOOL_CALL_RESULT")).toBe(false);
      expect((await getLatestRunForThread(harness.db, { threadId: at.threadId }))?.status).toBe("failed");
    });

    test("another thread's call: no result attaches to it from here, and that thread is untouched", async () => {
      const other = await setUp();
      const otherCall = `lgh-${crypto.randomUUID()}`;
      const otherInterrupt = interruptOf(await asked({ ...other, toolCallId: otherCall }))!.interrupts[0]!;

      const at = await setUp();
      const toolCallId = `lgh-${crypto.randomUUID()}`;
      const interrupt = interruptOf(await asked({ ...at, toolCallId }))!.interrupts[0]!;
      // The answer's run sends a result for the other thread's call, as if it were the answered one.
      emulator.respondWith({
        kind: "replay",
        frames: [
          { type: "RUN_STARTED", threadId: "t", runId: "r2" },
          { type: "TOOL_CALL_RESULT", messageId: "lgh-foreign-result", toolCallId: otherCall, content: "Deleted" },
          { type: "RUN_FINISHED", threadId: "t", runId: "r2" },
        ],
      });
      const frames = await readSseEvents(await resume({ ...at, entries: [{ interruptId: interrupt.id, status: "resolved", payload: { approved: true } }] }));
      expect(frames.at(-1)).toMatchObject({ type: "RUN_ERROR", code: "remote" });
      expect(frames.some((frame) => frame.type === "TOOL_CALL_RESULT")).toBe(false);

      // The other thread still waits for its own answer; nothing was written to it.
      const [otherRow] = await harness.db.select().from(runInterrupts).where(eq(runInterrupts.id, otherInterrupt.id));
      expect(otherRow?.status).toBe("pending");
      const { messages } = (await (await getMessages(harness.app, { userId: other.userId, threadId: other.threadId })).json()) as { messages: Array<{ role: string }> };
      expect(messages.filter((message) => message.role === "tool")).toEqual([]);
    });
  });

  test("an approval raised inside a subagent keeps where it hangs", async () => {
    const userId = await seedActor(harness.db);
    actors.push(userId);
    const botId = await remoteBot(userId);
    const threadId = crypto.randomUUID();
    emulator.respondWith({
      kind: "replay",
      frames: [
        { type: "RUN_STARTED", threadId: "t", runId: "r" },
        { type: "MESSAGES_SNAPSHOT", messages: [{ id: "sub-root", role: "assistant", content: "", toolCalls: [
          { id: "task-1", type: "function", function: { name: "task", arguments: '{"goal":"clean"}' } },
        ] }] },
        { type: "SUBAGENT_STARTED", subagentRunId: "sub-1", name: "cleaner", parentToolCallId: "task-1" },
        { type: "MESSAGES_SNAPSHOT", messages: [{ id: "sub-ai-1", role: "assistant", content: "", subagentRunId: "sub-1", toolCalls: [
          { id: "sub-call-1", type: "function", function: { name: "delete_file", arguments: "{}" } },
        ] }] },
        { type: "SUBAGENT_FINISHED", subagentRunId: "sub-1", outcome: { type: "suspended" } },
        {
          type: "RUN_FINISHED",
          threadId: "t",
          runId: "r",
          outcome: {
            type: "interrupt",
            interrupts: [{ id: "agent-sub-1", reason: "tool_call", toolCallId: "sub-call-1", subagentRunId: "sub-1", responseSchema: APPROVAL_SCHEMA }],
          },
        },
      ],
    });
    const response = await postRun(harness.app, {
      userId,
      botId,
      body: runBody({ threadId, messages: [{ id: crypto.randomUUID(), role: "user", content: "Dọn dẹp" }] }),
    });
    const frames = await readSseEvents(response);
    const normalize = createSnapshotNormalizer();
    const liveFrames = frames.flatMap(normalize);
    expect(liveFrames.findIndex((frame) => frame.type === "TOOL_CALL_START" && "toolCallId" in frame && frame.toolCallId === "task-1"))
      .toBeLessThan(liveFrames.findIndex((frame) => frame.type === "SUBAGENT_STARTED"));
    expect(liveFrames).toContainEqual(expect.objectContaining({ type: "TOOL_CALL_START", toolCallId: "sub-call-1", subagentRunId: "sub-1" }));
    const finished = frames.at(-1) as BaseEvent & { outcome?: { interrupts: Interrupt[] } };
    expect(finished.outcome?.interrupts[0]?.metadata.ownbot).toMatchObject({
      kind: "remote_approval",
      toolCallId: "sub-call-1",
      subagentRunId: "sub-1",
      parentToolCallId: "task-1",
    });
    const [row] = await harness.db.select().from(runInterrupts).where(eq(runInterrupts.threadId, threadId));
    expect(row).toMatchObject({ subagentRunId: "sub-1", parentToolCallId: "task-1", parentSubagentRunId: null, anchorMessageId: "sub-ai-1" });

    const waitingHistory = (await (await getMessages(harness.app, { userId, threadId })).json()) as ThreadHistoryResponse;
    const waitingTree = toThreadMessages(waitingHistory.messages, waitingHistory.headId);
    const holder = waitingTree.messages.find((entry) => entry.message.id === "sub-root")?.message;
    expect(holder?.role).toBe("assistant");
    const task = holder?.role === "assistant" ? holder.content.find((part) => part.type === "tool-call" && part.toolCallId === "task-1") : undefined;
    const nested = task?.type === "tool-call" ? task.messages?.[0] : undefined;
    const gated = nested?.role === "assistant" ? nested.content.find((part) => part.type === "tool-call" && part.toolCallId === "sub-call-1") : undefined;
    expect(gated?.type === "tool-call" ? gated.approval?.id : undefined).toBe(finished.outcome!.interrupts[0]!.id);

    emulator.respondWith({ kind: "replay", frames: [
      { type: "RUN_STARTED", threadId: "t", runId: "r2" },
      { type: "SUBAGENT_STARTED", subagentRunId: "sub-1", name: "cleaner", parentToolCallId: "task-1" },
      { type: "TOOL_CALL_START", toolCallId: "sub-call-1", toolCallName: "delete_file", subagentRunId: "sub-1" },
      { type: "TOOL_CALL_ARGS", toolCallId: "sub-call-1", delta: "{}", subagentRunId: "sub-1" },
      { type: "TOOL_CALL_END", toolCallId: "sub-call-1", subagentRunId: "sub-1" },
      { type: "TOOL_CALL_RESULT", messageId: "sub-result-1", toolCallId: "sub-call-1", content: "deleted", role: "tool", subagentRunId: "sub-1" },
      { type: "SUBAGENT_FINISHED", subagentRunId: "sub-1", outcome: { type: "success" } },
      { type: "TOOL_CALL_RESULT", messageId: "task-result-1", toolCallId: "task-1", content: "cleaned", role: "tool" },
      { type: "TEXT_MESSAGE_START", messageId: "sub-answer-1", role: "assistant" },
      { type: "TEXT_MESSAGE_CONTENT", messageId: "sub-answer-1", delta: "Done." },
      { type: "TEXT_MESSAGE_END", messageId: "sub-answer-1" },
      { type: "RUN_FINISHED", threadId: "t", runId: "r2" },
    ] });
    const ownbotInterruptId = finished.outcome!.interrupts[0]!.id;
    const resumed = await readSseEvents(await resume({ userId, botId, threadId, entries: [
      { interruptId: ownbotInterruptId, status: "resolved", payload: { approved: true } },
    ] }));
    expect(resumed.at(-1)).toMatchObject({ type: "RUN_FINISHED" });
    const request = emulator.requests.at(-1)!;
    expect(request.body?.resume).toEqual([{ interruptId: "agent-sub-1", status: "resolved", payload: { approved: true } }]);
    expect(request.body?.threadId).toBe(remoteThreadId(botId, threadId));
    const completedHistory = (await (await getMessages(harness.app, { userId, threadId })).json()) as ThreadHistoryResponse;
    expect(completedHistory.messages.filter((message) => message.role === "tool" && message.toolCallId === "sub-call-1")).toHaveLength(1);
    const completedTree = toThreadMessages(completedHistory.messages, completedHistory.headId);
    const completedHolder = completedTree.messages.find((entry) => entry.message.id === "sub-root")?.message;
    const completedTask = completedHolder?.role === "assistant" ? completedHolder.content.find((part) => part.type === "tool-call" && part.toolCallId === "task-1") : undefined;
    expect(completedTask?.type === "tool-call" ? completedTask.messages : undefined).toHaveLength(1);
    const completedNested = completedTask?.type === "tool-call" ? completedTask.messages?.[0] : undefined;
    expect(completedNested?.status).toMatchObject({ type: "complete" });
    const completedCall = completedNested?.role === "assistant" ? completedNested.content.find((part) => part.type === "tool-call" && part.toolCallId === "sub-call-1") : undefined;
    expect(completedCall?.type === "tool-call" ? completedCall.result : undefined).toBe("deleted");
    expect(completedTree.messages.some((entry) => entry.message.id === "sub-ai-1")).toBe(false);
    const eventLog = await harness.db.select().from(events).where(eq(events.threadId, threadId)).orderBy(asc(events.seq));
    const storedRows = await loadMessages(harness.db, { threadId, userId });
    expect(compareProjection(eventLog, storedRows).problems).toEqual([]);
  });
});

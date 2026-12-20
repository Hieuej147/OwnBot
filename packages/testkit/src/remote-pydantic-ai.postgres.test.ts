import type { BaseEvent } from "@ag-ui/core";
import { verifyEvents } from "@ag-ui/client";
import { asc, eq } from "drizzle-orm";
import { from, lastValueFrom, toArray } from "rxjs";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { compareProjection } from "@ownbot/core";
import { deleteUsersByIds, events, loadMessages, runInterrupts, runs } from "@ownbot/db";
import { parseRemoteAgentSettings } from "@ownbot/runner/env.ts";
import { remoteThreadId } from "@ownbot/runner/executor/remote-runtime.ts";
import { type AgUiEmulator, startAgUiEmulator } from "./agui-emulator.ts";
import { recordedRun } from "./agui-remote-fixtures.ts";
import { type AgentHarness, createAgentHarness, getMessages, postRun, readSseEvents, runBody, seedActor, asUser } from "./harness.ts";

/**
 * The recorded approval round trips of apps/agent-pydantic-ai (recorded/pydantic-ai.json) through
 * OwnBot: the agent's interrupt becomes OwnBot's, the person's answer goes back under the agent's id
 * with the transcript the agent was recorded with, and the result of the call, which the resumed
 * stream sends without starting the call again, attaches to it.
 */

const enabled = process.env.VERIFY_DATABASE === "1";

type Frame = BaseEvent & Record<string, unknown>;
interface MessageJson {
  id: string;
  role: string;
  content: string;
  toolCallId?: string;
  toolCalls?: Array<{ id: string }>;
  interrupts?: Array<{ id: string; toolCallId: string }>;
}

describe.skipIf(!enabled)("pydantic-ai recording through OwnBot (Postgres, emulator)", () => {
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

  async function setUp() {
    const userId = await seedActor(harness.db);
    actors.push(userId);
    const response = await harness.app.request("/api/bots", {
      method: "POST",
      headers: { "content-type": "application/json", ...asUser(userId) },
      body: JSON.stringify({ name: "Pydantic AI", runtime: { kind: "agui_remote", endpointUrl: emulator.url } }),
    });
    const botId = ((await response.json()) as { bot: { id: string } }).bot.id;
    return { userId, botId, threadId: crypto.randomUUID() };
  }

  async function play(input: { userId: string; botId: string; threadId: string; frames: readonly object[]; messages: unknown[]; resume?: unknown[] }) {
    emulator.respondWith({ kind: "replay", frames: input.frames });
    const response = await postRun(harness.app, {
      userId: input.userId,
      botId: input.botId,
      body: runBody({ threadId: input.threadId, messages: input.messages, ...(input.resume ? { resume: input.resume } : {}) }),
    });
    expect(response.status).toBe(200);
    const frames = (await readSseEvents(response)) as Frame[];
    await lastValueFrom(from(frames).pipe(verifyEvents(), toArray()));
    return frames;
  }

  test.each([
    { asking: "ask", answering: "approve", payload: { approved: true }, decision: "approved", result: "Deleted the note 'groceries'.", reply: "Đã xoá ghi chú “groceries”." },
    { asking: "ask-rejected", answering: "reject", payload: { approved: false, reason: "Keep it." }, decision: "rejected", result: "Keep it.", reply: "Nothing was deleted." },
  ])("$answering: asked as OwnBot's approval, answered to the agent as recorded, the result on the call", async ({ asking, answering, payload, decision, result, reply }) => {
    const ask = recordedRun(asking);
    const answer = recordedRun(answering);
    const toolCallId = (ask.frames.find((frame) => frame.type === "TOOL_CALL_START")!.toolCallId as string);
    const { userId, botId, threadId } = await setUp();
    const user = ask.request.messages[0] as { id: string; role: string; content: string };

    const asked = await play({ userId, botId, threadId, frames: ask.frames, messages: [user] });
    const outcome = (asked.at(-1) as Frame & { outcome?: { type: string; interrupts: Array<{ id: string; toolCallId: string; metadata: { ownbot: Record<string, unknown> } }> } }).outcome;
    expect(outcome?.type).toBe("interrupt");
    const interrupt = outcome!.interrupts[0]!;
    expect(interrupt).toMatchObject({ toolCallId, metadata: { ownbot: { kind: "remote_approval", toolCallId, toolName: "delete_note" } } });
    expect(JSON.stringify(asked)).not.toContain("int-call_delete");
    const [row] = await harness.db.select().from(runInterrupts).where(eq(runInterrupts.id, interrupt.id));
    expect(row).toMatchObject({ origin: "remote", remoteInterruptId: `int-${toolCallId}`, status: "pending" });

    await play({ userId, botId, threadId, frames: answer.frames, messages: [], resume: [{ interruptId: interrupt.id, status: "resolved", payload }] });

    // What the agent got is what it was recorded with: its own interrupt id, the payload, and the
    // transcript holding its call under the empty message it opened for it.
    const request = emulator.requests.at(-1)!;
    expect(request.validInput).toBe(true);
    expect(request.body?.threadId).toBe(remoteThreadId(botId, threadId));
    expect(request.body?.forwardedProps).toEqual({ ownbot: { conversationId: request.body?.threadId, purpose: "chat" } });
    expect(request.body?.resume).toEqual(answer.request.resume);
    expect(request.body?.messages).toEqual(answer.request.messages);
    // Including the call's provider state as the agent streamed it: from it the agent
    // rebuilt the call with its thought signature for the model (pydantic-ai-recording.test.ts).
    const sentCall = (request.body?.messages as Array<{ toolCalls?: Array<{ id: string; encryptedValue?: string }> }>)
      .flatMap((message) => message.toolCalls ?? [])
      .find((call) => call.id === toolCallId);
    expect(sentCall?.encryptedValue).toBe(ask.frames.find((frame) => frame.type === "REASONING_ENCRYPTED_VALUE" && frame.entityId === toolCallId)!.encryptedValue);

    const [answered] = await harness.db.select().from(runInterrupts).where(eq(runInterrupts.id, interrupt.id));
    expect(answered).toMatchObject({ status: "resolved", decision });
    const statuses = await harness.db.select({ status: runs.status }).from(runs).where(eq(runs.threadId, threadId)).orderBy(runs.createdAt);
    expect(statuses.map((entry) => entry.status)).toEqual(["completed", "completed"]);

    const { messages } = (await (await getMessages(harness.app, { userId, threadId })).json()) as { messages: MessageJson[] };
    expect(messages.filter((message) => message.role === "tool")).toEqual([expect.objectContaining({ toolCallId, content: result })]);
    expect(messages.find((message) => message.toolCalls?.some((call) => call.id === toolCallId))).toMatchObject({ role: "assistant", content: "" });
    expect(messages.at(-1)).toMatchObject({ role: "assistant", content: reply });

    const log = await harness.db.select().from(events).where(eq(events.threadId, threadId)).orderBy(asc(events.seq));
    expect(compareProjection(log, await loadMessages(harness.db, { threadId, userId })).problems).toEqual([]);
  });
});

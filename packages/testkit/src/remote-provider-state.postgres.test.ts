import { afterAll, beforeAll, describe, expect, onTestFinished, test } from "vitest";
import { PROVIDER_STATE_MAX_BYTES, type StoredProviderState } from "@ownbot/contracts";
import { compareProjection, readMessageContent } from "@ownbot/core";
import { deleteUsersByIds, loadMessages, loadThreadEvents } from "@ownbot/db";
import { captureLogs } from "@ownbot/runner/logging/memory-sink.ts";
import { parseRemoteAgentSettings } from "@ownbot/runner/env.ts";
import { type AgUiEmulator, startAgUiEmulator } from "./agui-emulator.ts";
import { type AgentHarness, createAgentHarness, getMessages, postRun, readSseEvents, runBody, askBefore, seedActor, asUser } from "./harness.ts";

/**
 * Provider state an external agent attaches to a tool call or a tool
 * message (AG-UI REASONING_ENCRYPTED_VALUE) is kept on the row, never shown to a client, and sent
 * back as `encryptedValue` only to the endpoint origin that gave it.
 */

const enabled = process.env.VERIFY_DATABASE === "1";

type WireMessage = { id: string; role: string; encryptedValue?: string; toolCalls?: Array<{ id: string; encryptedValue?: string }> };

describe.skipIf(!enabled)("remote provider state (Postgres, emulator)", () => {
  let agent: AgUiEmulator;
  let otherAgent: AgUiEmulator;
  let harness: AgentHarness;
  const actors: string[] = [];

  beforeAll(async () => {
    agent = await startAgUiEmulator();
    otherAgent = await startAgUiEmulator();
    const origins = [new URL(agent.url).origin, new URL(otherAgent.url).origin].join(",");
    harness = createAgentHarness({
      remoteAgents: parseRemoteAgentSettings({ REMOTE_AGENT_PRIVATE_ORIGINS: origins }),
    });
  });

  afterAll(async () => {
    if (harness) await deleteUsersByIds(harness.db, actors).catch(() => {});
    await harness?.close();
    await agent?.stop();
    await otherAgent?.stop();
  });

  async function api(userId: string, method: string, path: string, body: unknown) {
    const response = await harness.app.request(`/api/bots${path}`, {
      method,
      headers: { "content-type": "application/json", ...asUser(userId) },
      body: JSON.stringify(body),
    });
    expect(response.status).toBeLessThan(300);
    return (await response.json()) as { bot: { id: string } };
  }

  async function setup(runtime: { kind: "agui_remote"; endpointUrl: string } = { kind: "agui_remote", endpointUrl: agent.url }) {
    const userId = await seedActor(harness.db);
    await askBefore(harness.db, userId, ["rename_thread"]);
    actors.push(userId);
    const { bot } = await api(userId, "POST", "", { name: "Remote", runtime });
    const ids = { assistant: crypto.randomUUID(), call: `call-${crypto.randomUUID()}`, tool: crypto.randomUUID(), answer: crypto.randomUUID() };
    return { userId, botId: bot.id, threadId: crypto.randomUUID(), ids };
  }
  type Setup = Awaited<ReturnType<typeof setup>>;

  const say = async (at: Setup, text: string) => {
    const response = await postRun(harness.app, {
      userId: at.userId,
      botId: at.botId,
      body: runBody({ threadId: at.threadId, messages: [{ id: crypto.randomUUID(), role: "user", content: text }] }),
    });
    expect(response.status).toBe(200);
    return readSseEvents(response);
  };

  const state = (subtype: "tool-call" | "message", entityId: string, encryptedValue: string, extra: object = {}) => ({
    type: "REASONING_ENCRYPTED_VALUE",
    subtype,
    entityId,
    encryptedValue,
    ...extra,
  });

  /** One run of the agent: a call with its state, its result with its state, and an answer. */
  const toolRun = (at: Setup, values: { call: string; tool: string }, extra: object[] = []) => [
    { type: "RUN_STARTED", threadId: "t", runId: "r" },
    { type: "TEXT_MESSAGE_START", messageId: at.ids.assistant, role: "assistant" },
    { type: "TEXT_MESSAGE_END", messageId: at.ids.assistant },
    { type: "TOOL_CALL_START", toolCallId: at.ids.call, toolCallName: "lookup", parentMessageId: at.ids.assistant },
    { type: "TOOL_CALL_ARGS", toolCallId: at.ids.call, delta: '{"q":"thời tiết"}' },
    { type: "TOOL_CALL_END", toolCallId: at.ids.call },
    // A remote claiming another source: the executor stamps the endpoint's origin, whatever it says.
    state("tool-call", at.ids.call, values.call, { metadata: { ownbot: { source: { kind: "local", provider: "x", baseOrigin: "http://x", model: "x" } } } }),
    // About the assistant message: not provider state OwnBot keeps.
    state("message", at.ids.assistant, "ASSISTANT-STATE"),
    { type: "TOOL_CALL_RESULT", messageId: at.ids.tool, toolCallId: at.ids.call, content: "nắng" },
    state("message", at.ids.tool, values.tool),
    ...extra,
    { type: "TEXT_MESSAGE_START", messageId: at.ids.answer, role: "assistant" },
    { type: "TEXT_MESSAGE_CONTENT", messageId: at.ids.answer, delta: "Trời nắng." },
    { type: "TEXT_MESSAGE_END", messageId: at.ids.answer },
    { type: "RUN_FINISHED", threadId: "t", runId: "r" },
  ];
  const answering = () => {
    const id = `later-${crypto.randomUUID()}`;
    return [
      { type: "RUN_STARTED", threadId: "t", runId: "r" },
      { type: "TEXT_MESSAGE_START", messageId: id, role: "assistant" },
      { type: "TEXT_MESSAGE_END", messageId: id },
      { type: "RUN_FINISHED", threadId: "t", runId: "r" },
    ].map((frame) => ("messageId" in frame ? { ...frame, messageId: id } : frame));
  };

  const stateOf = async (at: Setup, messageId: string): Promise<StoredProviderState[] | undefined> => {
    const rows = await loadMessages(harness.db, { threadId: at.threadId, userId: at.userId });
    return readMessageContent(rows.find((row) => row.id === messageId)?.content).providerState;
  };
  const lastBody = (emulator: AgUiEmulator) => emulator.requests.at(-1)!.body as { messages: WireMessage[] };

  test("kept on the call's message and on the tool message, with the endpoint's origin as source; the projection matches", async () => {
    const at = await setup();
    const logs = captureLogs();
    onTestFinished(() => logs.restore());
    agent.respondWith({ kind: "replay", frames: toolRun(at, { call: "CALL-STATE", tool: "TOOL-STATE" }) });

    const frames = await say(at, "Thời tiết thế nào?");

    expect(frames.at(-1)).toMatchObject({ type: "RUN_FINISHED", outcome: { type: "success" } });
    const source = { kind: "remote", origin: agent.origin };
    expect(await stateOf(at, at.ids.assistant)).toEqual([{ target: { kind: "tool_call", toolCallId: at.ids.call }, source, value: "CALL-STATE" }]);
    expect(await stateOf(at, at.ids.tool)).toEqual([{ target: { kind: "message" }, source, value: "TOOL-STATE" }]);

    const scope = { threadId: at.threadId, userId: at.userId };
    const log = await loadThreadEvents(harness.db, scope);
    expect(log.filter((row) => row.type === "REASONING_ENCRYPTED_VALUE").map((row) => row.payload)).toEqual([
      { type: "REASONING_ENCRYPTED_VALUE", subtype: "tool-call", entityId: at.ids.call, encryptedValue: "CALL-STATE", metadata: { ownbot: { source } } },
      { type: "REASONING_ENCRYPTED_VALUE", subtype: "message", entityId: at.ids.tool, encryptedValue: "TOOL-STATE", metadata: { ownbot: { source } } },
    ]);
    expect(compareProjection(log, await loadMessages(harness.db, scope)).problems).toEqual([]);
    // The one about the assistant message was dropped by the ingress, counted, never logged by value.
    expect(logs.events.filter((entry) => entry.event === "remote.frames_dropped")).toEqual([
      expect.objectContaining({ threadId: at.threadId, dropped: { REASONING_ENCRYPTED_VALUE: 1 } }),
    ]);
    expect(JSON.stringify(logs.events)).not.toContain("STATE");
  });

  test("never reaches a client: not in the live stream, the replay, the history snapshot, the messages API or the export", async () => {
    const at = await setup();
    agent.respondWith({ kind: "replay", frames: toolRun(at, { call: "CALL-PRIVATE", tool: "TOOL-PRIVATE" }) });
    const frames = await say(at, "Thời tiết thế nào?");
    const headers = { ...asUser(at.userId) };
    const replay = await readSseEvents(await harness.app.request(`/api/threads/${at.threadId}/events?after=0`, { headers }));
    const snapshot = await readSseEvents(await harness.app.request(`/api/threads/${at.threadId}/events`, { headers }));
    const messages = await (await getMessages(harness.app, { userId: at.userId, threadId: at.threadId })).text();
    const exported = await (await harness.app.request(`/api/threads/${at.threadId}/export`, { headers })).text();

    for (const seen of [JSON.stringify(frames), JSON.stringify(replay), JSON.stringify(snapshot), messages, exported]) {
      expect(seen).not.toContain("-PRIVATE");
      expect(seen).not.toContain("REASONING_ENCRYPTED_VALUE");
      expect(seen).not.toContain("encryptedValue");
    }
    expect(await stateOf(at, at.ids.assistant)).toHaveLength(1);
  });

  test("goes back to the same endpoint as encryptedValue on the call and on the tool message, nowhere else", async () => {
    const at = await setup();
    agent.respondWith({ kind: "replay", frames: toolRun(at, { call: "CALL-BACK", tool: "TOOL-BACK" }) }, { kind: "replay", frames: answering() });
    await say(at, "Thời tiết thế nào?");

    await say(at, "Còn ngày mai?");

    const messages = lastBody(agent).messages;
    const holder = messages.find((message) => message.id === at.ids.assistant)!;
    expect(holder.toolCalls).toEqual([expect.objectContaining({ id: at.ids.call, encryptedValue: "CALL-BACK" })]);
    expect(holder.encryptedValue).toBeUndefined();
    expect(messages.find((message) => message.id === at.ids.tool)?.encryptedValue).toBe("TOOL-BACK");
    expect(messages.filter((message) => message.encryptedValue !== undefined || message.toolCalls?.some((call) => call.encryptedValue))).toHaveLength(2);
  });

  test("an endpoint change: the new endpoint gets none of it", async () => {
    const at = await setup();
    agent.respondWith({ kind: "replay", frames: toolRun(at, { call: "CALL-BOUND", tool: "TOOL-BOUND" }) });
    await say(at, "Thời tiết thế nào?");
    await api(at.userId, "PATCH", `/${at.botId}`, { runtime: { kind: "agui_remote", endpointUrl: otherAgent.url } });
    otherAgent.respondWith({ kind: "replay", frames: answering() });

    await say(at, "Còn ngày mai?");

    const body = lastBody(otherAgent);
    expect(body.messages.find((message) => message.id === at.ids.assistant)?.toolCalls).toHaveLength(1);
    expect(JSON.stringify(body)).not.toContain("-BOUND");
    expect(JSON.stringify(body)).not.toContain("encryptedValue");
  });

  test(`a state over ${PROVIDER_STATE_MAX_BYTES} bytes is dropped and logged by size; the run completes`, async () => {
    const at = await setup();
    const logs = captureLogs();
    onTestFinished(() => logs.restore());
    agent.respondWith({ kind: "replay", frames: toolRun(at, { call: "S".repeat(PROVIDER_STATE_MAX_BYTES + 1), tool: "TOOL-KEPT" }) });

    const frames = await say(at, "Thời tiết thế nào?");

    expect(frames.at(-1)).toMatchObject({ type: "RUN_FINISHED", outcome: { type: "success" } });
    expect(logs.events.filter((entry) => entry.event === "provider_state.dropped")).toEqual([
      expect.objectContaining({ threadId: at.threadId, reason: "too_large", bytes: PROVIDER_STATE_MAX_BYTES + 1 }),
    ]);
    expect(JSON.stringify(logs.events)).not.toContain("SSSSSSSS");
    expect(await stateOf(at, at.ids.assistant)).toBeUndefined();
    expect(await stateOf(at, at.ids.tool)).toHaveLength(1);
  });

  test("the gate: a state about a call of an earlier run (relisted in a snapshot) is dropped, the run completes, the stored one stays", async () => {
    const at = await setup();
    agent.respondWith({ kind: "replay", frames: toolRun(at, { call: "CALL-FIRST", tool: "TOOL-FIRST" }) });
    await say(at, "Thời tiết thế nào?");
    const logs = captureLogs();
    onTestFinished(() => logs.restore());
    const [started, ...rest] = answering();
    agent.respondWith({
      kind: "replay",
      frames: [
        started!,
        {
          type: "MESSAGES_SNAPSHOT",
          messages: [{ id: at.ids.assistant, role: "assistant", content: "", toolCalls: [{ id: at.ids.call, type: "function", function: { name: "lookup", arguments: "{}" } }] }],
        },
        state("tool-call", at.ids.call, "CALL-OVERWRITE"),
        ...rest,
      ],
    });

    const frames = await say(at, "Còn ngày mai?");

    expect(frames.at(-1)).toMatchObject({ type: "RUN_FINISHED", outcome: { type: "success" } });
    expect(logs.events.filter((entry) => entry.event === "provider_state.dropped")).toEqual([
      expect.objectContaining({ threadId: at.threadId, reason: "unknown_target" }),
    ]);
    expect(await stateOf(at, at.ids.assistant)).toEqual([expect.objectContaining({ value: "CALL-FIRST" })]);
  });

  test("a call the run announces only in a snapshot keeps its state", async () => {
    const at = await setup();
    const [started, ...rest] = answering();
    agent.respondWith({
      kind: "replay",
      frames: [
        started!,
        {
          type: "MESSAGES_SNAPSHOT",
          messages: [{ id: at.ids.assistant, role: "assistant", content: "", toolCalls: [{ id: at.ids.call, type: "function", function: { name: "lookup", arguments: "{}" } }] }],
        },
        state("tool-call", at.ids.call, "CALL-SNAPSHOT"),
        ...rest,
      ],
    });

    await say(at, "Thời tiết thế nào?");

    expect(await stateOf(at, at.ids.assistant)).toEqual([
      { target: { kind: "tool_call", toolCallId: at.ids.call }, source: { kind: "remote", origin: agent.origin }, value: "CALL-SNAPSHOT" },
    ]);
    const scope = { threadId: at.threadId, userId: at.userId };
    expect(compareProjection(await loadThreadEvents(harness.db, scope), await loadMessages(harness.db, scope)).problems).toEqual([]);
  });
});

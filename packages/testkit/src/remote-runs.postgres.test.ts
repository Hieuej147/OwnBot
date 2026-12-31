import type { ActivitySnapshotEvent, BaseEvent } from "@ag-ui/core";
import { verifyEvents } from "@ag-ui/client";
import { FakeArtifactStore } from "@ownbot/adapters";
import { and, asc, eq } from "drizzle-orm";
import { from, lastValueFrom, toArray } from "rxjs";
import { afterAll, afterEach, beforeAll, describe, expect, onTestFinished, test, vi } from "vitest";
import { A2UI_CATALOG, CONTEXT_COMPACTED_EVENT, UI_SHOWN_NOTE, REFUSED_RUN_ERROR_MESSAGE, REMOTE_RUN_ERROR_MESSAGE, REMOTE_UNREACHABLE_RUN_ERROR_MESSAGE, REMOTE_INTERRUPTED_RUN_ERROR_MESSAGE, readA2uiActivity } from "@ownbot/contracts";
import {
  type Db,
  bots, createThread, deleteThread, deleteUsersByIds, getThreadForUser,
  events,
  getLatestRunForThread,
  insertPolicyRule,
  jobOutbox,
  listAuditEvents,
  usageRecords,
} from "@ownbot/db";
import { type AgentRuntime } from "@ownbot/runner/executor/agent-runtime.ts";
import { type RemoteAgentSettings, parseRemoteAgentSettings } from "@ownbot/runner/env.ts";
import { captureLogs } from "@ownbot/runner/logging/memory-sink.ts";
import { createRemoteAgUiRuntime, remoteThreadId } from "@ownbot/runner/executor/remote-runtime.ts";
import { RunRegistry } from "@ownbot/runner/executor/run-registry.ts";
import { createRunWorker } from "@ownbot/runner/services/run-worker.ts";
import { framesOf } from "@ownbot/runner/executor/internal-runtime.ts";
import { type AgUiEmulator, type AgUiEmulatorResponse, startAgUiEmulator } from "./agui-emulator.ts";
import { AG_UI_FIXTURES } from "./agui-fixtures.ts";
import { GATE_FIXTURES } from "./agui-gate-fixtures.ts";
import { REMOTE_FIXTURES } from "./agui-remote-fixtures.ts";
import {
  type AgentHarness,
  createAgentHarness,
  getMessages,
  postRun,
  readSseEvents,
  runBody,
  seedActor,
  sseEvents,
  asUser,
} from "./harness.ts";
import { scriptTurns } from "../fixtures/scripted-turns.ts";

/**
 * A bot whose runtime is an external AG-UI agent, played
 * against the emulator. The run's frames reach the client and the log, its messages and run row
 * are written as they pass, the dial is governed and audited, the remote's usage is booked, and
 * stop, time limit and shutdown close the request.
 */

const enabled = process.env.VERIFY_DATABASE === "1";
const SECRET = "Bearer remote-test-secret";

interface MessageJson {
  id: string;
  role: string;
  content: string;
  toolCalls?: Array<{ id: string; function: { name: string; arguments: string } }>;
  toolCallId?: string;
}

const verified = (frames: BaseEvent[]) => lastValueFrom(from(frames).pipe(verifyEvents(), toArray()));

/** The settings of a deployment that lists `origin` as a private origin with a credential. */
function settingsFor(origin: string, extra: Record<string, string> = {}): RemoteAgentSettings {
  return parseRemoteAgentSettings({
    REMOTE_AGENT_PRIVATE_ORIGINS: origin,
    REMOTE_AGENT_CREDENTIALS: JSON.stringify({ [origin]: { header: "Authorization", value: SECRET } }),
    REMOTE_AGENT_IDLE_TIMEOUT_MS: "2000",
    ...extra,
  });
}

describe.skipIf(!enabled)("remote AG-UI runs (Postgres, emulator)", () => {
  let emulator: AgUiEmulator;
  let harness: AgentHarness;
  const titled: string[] = [];
  const actors: string[] = [];

  beforeAll(async () => {
    emulator = await startAgUiEmulator();
    harness = createAgentHarness({
      remoteAgents: settingsFor(emulator.origin),
      titleThread: async (job) => void titled.push(job.threadId),
      artifactStore: new FakeArtifactStore(),
    });
  });

  afterAll(async () => {
    await harness?.close();
    await emulator?.stop();
    await deleteUsersByIds(harness.db, actors).catch(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function actor(): Promise<string> {
    const id = await seedActor(harness.db);
    actors.push(id);
    return id;
  }

  async function remoteBot(app: AgentHarness["app"], userId: string, endpointUrl = emulator.url): Promise<string> {
    const response = await app.request("/api/bots", {
      method: "POST",
      headers: { "content-type": "application/json", ...asUser(userId) },
      body: JSON.stringify({ name: "Remote", runtime: { kind: "agui_remote", endpointUrl } }),
    });
    expect(response.status).toBe(201);
    return ((await response.json()) as { bot: { id: string } }).bot.id;
  }

  async function run(
    input: { userId: string; botId: string; threadId?: string; message?: { id: string; content: string } },
    on: AgentHarness = harness,
  ) {
    const threadId = input.threadId ?? crypto.randomUUID();
    const runId = crypto.randomUUID();
    const message = input.message ?? { id: crypto.randomUUID(), content: "Xin chào" };
    const response = await postRun(on.app, {
      userId: input.userId,
      botId: input.botId,
      body: runBody({ threadId, runId, messages: [{ id: message.id, role: "user", content: message.content }] }),
    });
    expect(response.status).toBe(200);
    const frames = await readSseEvents(response);
    return { threadId, runId, message, frames };
  }

  async function messagesOf(userId: string, threadId: string, on: AgentHarness = harness): Promise<MessageJson[]> {
    const response = await getMessages(on.app, { userId, threadId });
    expect(response.status).toBe(200);
    return ((await response.json()) as { messages: MessageJson[] }).messages;
  }

  const usageOf = (db: Db, threadId: string, runId: string) =>
    db.select().from(usageRecords).where(and(eq(usageRecords.threadId, threadId), eq(usageRecords.runId, runId)));

  const storedTypes = async (threadId: string) =>
    await harness.db
      .select({ type: events.type, payload: events.payload })
      .from(events)
      .where(eq(events.threadId, threadId))
      .orderBy(events.seq);

  test("persists tool-result A2UI across runs and delivers a validated action under the agent's surface ID", async () => {
    const userId = await actor();
    const stranger = await actor();
    const botId = await remoteBot(harness.app, userId);
    const wire = "agent-choice-form";
    const paint = (toolCallId: string, label: string): AgUiEmulatorResponse => ({ kind: "replay", frames: [
      { type: "RUN_STARTED", threadId: "wire", runId: "wire" },
      { type: "TOOL_CALL_START", toolCallId, toolCallName: "external_ui" },
      { type: "TOOL_CALL_END", toolCallId },
      { type: "TOOL_CALL_RESULT", toolCallId, messageId: `${toolCallId}-result`, content: JSON.stringify({ a2ui_operations: [
        { version: "v0.9", createSurface: { surfaceId: wire, catalogId: A2UI_CATALOG } },
        { version: "v0.9", updateComponents: { surfaceId: wire, components: [
          { id: "root", component: "Button", child: "label", action: { event: { name: "choose", context: { value: "saved" } } } },
          { id: "label", component: "Text", text: label },
        ] } },
      ] }) },
      { type: "RUN_FINISHED", threadId: "wire", runId: "wire" },
    ] });
    const surfaceOf = (frames: BaseEvent[]) => frames.flatMap((event) => {
      if (event.type !== "ACTIVITY_SNAPSHOT") return [];
      const surface = readA2uiActivity(event as Parameters<typeof readA2uiActivity>[0]);
      return surface ? [surface] : [];
    }).at(-1)!;
    emulator.respondWith(paint("first-form", "Pick one"));
    const first = await run({ userId, botId });
    const initial = surfaceOf(first.frames);
    expect(initial).toMatchObject({ revision: 1, catalogId: A2UI_CATALOG });
    emulator.respondWith(paint("edit-form", "Pick again"));
    const second = await run({ userId, botId, threadId: first.threadId });
    expect(surfaceOf(second.frames)).toMatchObject({ revision: 2, surfaceId: initial.surfaceId, anchorMessageId: initial.anchorMessageId });
    const path = `/api/threads/${first.threadId}/surfaces/${initial.surfaceId}/actions`;
    const click = (actor: string, revision: number) => harness.app.request(path, { method: "POST",
      headers: { "content-type": "application/json", ...asUser(actor) },
      body: JSON.stringify({ revision, actionId: "choose", componentId: "root", values: {}, idempotencyKey: crypto.randomUUID() }),
    });
    expect((await click(stranger, 2)).status).toBe(404);
    expect((await click(userId, 1)).status).toBe(409);
    const response = await click(userId, 2);
    expect(response.status).toBe(202);
    const { runId } = await response.json() as { runId: string };
    const scope = { userId, threadId: first.threadId, runId };
    const worker = createRunWorker({ db: harness.db, runs: new RunRegistry({ db: harness.db }),
      host: { async start() {}, async stop() {}, completion: Promise.resolve() },
      remoteRuntime: (bot) => createRemoteAgUiRuntime({ bot, settings: settingsFor(emulator.origin) }),
    });
    emulator.respondWith({ kind: "replay", frames: [
      { type: "RUN_STARTED", threadId: "wire", runId: "wire" }, { type: "RUN_FINISHED", threadId: "wire", runId: "wire" },
    ] });
    await worker.wakeRun(scope);
    expect(emulator.requests.at(-1)?.body?.forwardedProps).toMatchObject({ a2uiAction: { userAction: {
      name: "choose", surfaceId: wire, sourceComponentId: "root", context: { value: "saved" },
    } } });
    expect(JSON.stringify(await storedTypes(first.threadId))).not.toContain(wire);
  });

  test.each([
    { name: "by name", tool: "html_render", args: (page: object) => page },
    { name: "through tool_call", tool: "tool_call", args: (page: object) => ({ id: "ownbot.html_render", arguments: page }) },
  ])("renders a remote agent's html_render call $name and continues with its receipt", async ({ tool, args }) => {
    vi.stubEnv("TOOL_POLICY_MODE", "always_allow");
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const userId = await actor();
    const botId = await remoteBot(harness.app, userId);
    const requestCount = emulator.requests.length;
    const toolCallId = "remote-page";
    const start = { type: "RUN_STARTED", threadId: "wire", runId: "wire" };
    const finish = { type: "RUN_FINISHED", threadId: "wire", runId: "wire" };
    const page = { title: "Greeting", summary: "A greeting card.", html: "<p>Xin chào</p>" };
    emulator.respondWith({ kind: "replay", frames: [start,
      { type: "TOOL_CALL_START", toolCallId, toolCallName: tool, parentMessageId: "remote-step" },
      { type: "TOOL_CALL_ARGS", toolCallId, delta: JSON.stringify(args(page)) },
      { type: "TOOL_CALL_END", toolCallId }, finish,
    ] });
    emulator.respondWith({ kind: "replay", frames: [start, finish] });
    const { frames } = await run({ userId, botId });
    expect(frames.filter((frame) => frame.type === "RUN_ERROR")).toEqual([]);
    expect(frames.at(-1)?.type).toBe("RUN_FINISHED");
    expect(emulator.requests).toHaveLength(requestCount + 2);
    expect(emulator.requests.at(-1)?.body?.messages).toContainEqual(expect.objectContaining({
      role: "tool", toolCallId, content: expect.stringContaining("surfaceId"),
    }));
    // The receipt tells the agent the page is on screen, so it answers instead of drawing it again.
    const messages = (emulator.requests.at(-1)?.body?.messages ?? []) as Array<{ toolCallId?: string; content?: string }>;
    const receipt = messages.find((message) => message.toolCallId === toolCallId);
    expect(JSON.parse(receipt?.content ?? "{}")).toMatchObject({ status: "shown", note: UI_SHOWN_NOTE });
  });

  test("persists independent pages when remote turns reuse a tool call ID", async () => {
    vi.stubEnv("TOOL_POLICY_MODE", "always_allow");
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const userId = await actor();
    const botId = await remoteBot(harness.app, userId);
    const toolCallId = "render-card";
    const start = { type: "RUN_STARTED", threadId: "wire", runId: "wire" };
    const finish = { type: "RUN_FINISHED", threadId: "wire", runId: "wire" };
    const seen = new Set<string>();
    for (const title of ["First card", "Second card"]) {
      const html = `<h1>${title}</h1>`;
      emulator.respondWith({ kind: "replay", frames: [start,
        { type: "TOOL_CALL_START", toolCallId, toolCallName: "html_render", parentMessageId: "card" },
        { type: "TOOL_CALL_ARGS", toolCallId, delta: JSON.stringify({ title, summary: title, html }) },
        { type: "TOOL_CALL_END", toolCallId }, finish,
      ] });
      emulator.respondWith({ kind: "replay", frames: [start, finish] });
      const { threadId, frames } = await run({ userId, botId });
      expect(frames.at(-1)?.type).toBe("RUN_FINISHED");
      const page = frames.find((frame): frame is ActivitySnapshotEvent => frame.type === "ACTIVITY_SNAPSHOT" && "htmlPage" in (frame as ActivitySnapshotEvent).content);
      expect(page).toBeDefined();
      const surfaceId = page!.messageId;
      expect(seen.has(surfaceId)).toBe(false);
      seen.add(surfaceId);
      const stored = await harness.app.request(`/api/threads/${threadId}/surfaces/${surfaceId}`, { headers: asUser(userId) });
      expect(stored.status).toBe(200);
      expect(await stored.json()).toMatchObject({ html });
    }
  });

  test("keeps an agent tool that shares a withheld name and refuses the withheld tool in the catalog", async () => {
    vi.stubEnv("TOOL_POLICY_MODE", "always_allow");
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const userId = await actor();
    const botId = await remoteBot(harness.app, userId);
    const start = { type: "RUN_STARTED", threadId: "wire", runId: "wire" };
    const finish = { ...start, type: "RUN_FINISHED" };
    const title = "This title must not be used";
    const call = (toolCallId: string, name: string, args: unknown) => [
      { type: "TOOL_CALL_START", toolCallId, toolCallName: name },
      { type: "TOOL_CALL_ARGS", toolCallId, delta: JSON.stringify(args) },
      { type: "TOOL_CALL_END", toolCallId },
    ];
    emulator.respondWith({ kind: "replay", frames: [start,
      ...call("own-command", "run_command", { command: "date" }),
      { type: "TOOL_CALL_RESULT", messageId: "own-result", toolCallId: "own-command", content: "Sunday", role: "tool" },
      ...call("wrapped-rename", "tool_call", { id: "rename_thread", arguments: { title } }), finish] },
    { kind: "replay", frames: [start, finish] });
    const { threadId, frames } = await run({ userId, botId });
    expect(frames.at(-1)?.type).toBe("RUN_FINISHED");
    const sent = emulator.requests.at(-1)?.body?.messages ?? [];
    expect(sent).toContainEqual(expect.objectContaining({ role: "tool", toolCallId: "wrapped-rename", error: "unknown_tool" }));
    const ownResults = frames.filter((frame) => frame.type === "TOOL_CALL_RESULT" && (frame as { toolCallId?: string }).toolCallId === "own-command");
    expect(ownResults).toEqual([expect.objectContaining({ content: "Sunday" })]);
    expect((await getThreadForUser(harness.db, { userId, threadId }))?.title).not.toBe(title);
  });

  test("answers a governed remote question in the same OwnBot run and continues with a tool message", async () => {
    // The test environment pins TOOL_POLICY_MODE=rules, which offers ask_user only under an allow
    // rule; always_allow is the shipped default (.env.example).
    vi.stubEnv("TOOL_POLICY_MODE", "always_allow");
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const userId = await actor();
    const stranger = await actor();
    const botId = await remoteBot(harness.app, userId);
    const threadId = crypto.randomUUID();
    const runId = crypto.randomUUID();
    const requestCount = emulator.requests.length;
    const toolCallId = "remote-question";
    const start = { type: "RUN_STARTED", threadId: "wire", runId: "wire" };
    const finish = { type: "RUN_FINISHED", threadId: "wire", runId: "wire" };
    emulator.respondWith({ kind: "replay", frames: [start,
      { type: "TOOL_CALL_START", toolCallId, toolCallName: "ask_user" },
      { type: "TOOL_CALL_ARGS", toolCallId, delta: JSON.stringify({ questions: [{ id: "topic", question: "Which topic?" }] }) },
      { type: "TOOL_CALL_END", toolCallId }, finish,
    ] });
    emulator.respondWith({ kind: "replay", frames: [start, finish] });
    const response = await postRun(harness.app, { userId, botId, body: runBody({ threadId, runId,
      messages: [{ id: crypto.randomUUID(), role: "user", content: "Ask a question first." }],
    }) });
    expect(response.status).toBe(200);
    let answered = false;
    for await (const frame of sseEvents(response)) {
      const event = frame as unknown as { name?: string; value?: { interruptId: string } };
      if (event.name !== "ownbot.cli.question" || !event.value) continue;
      const submit = (actor: string) => harness.app.request(`/api/approvals/inbox/${event.value!.interruptId}/answer`, {
        method: "POST", headers: { "content-type": "application/json", ...asUser(actor) },
        body: JSON.stringify({ answers: [{ questionId: "topic", answer: "Painting" }] }),
      });
      expect(emulator.requests).toHaveLength(requestCount + 1);
      expect((await submit(stranger)).status).toBe(404);
      const accepted = await submit(userId);
      expect(accepted.status).toBe(202);
      expect(await accepted.json()).toMatchObject({ threadId, runId });
      answered = true;
    }
    expect(answered).toBe(true);
    expect(emulator.requests).toHaveLength(requestCount + 2);
    expect(emulator.requests.at(-1)?.body?.messages).toContainEqual(expect.objectContaining({
      role: "tool", toolCallId, content: expect.stringContaining("Painting"),
    }));
  });

  test.each([
    ...AG_UI_FIXTURES.map((fixture) => ({ name: fixture.name, frames: fixture.frames, userMessage: fixture.userMessage, reply: /Hà Nội.*🌤$/ as RegExp | string, status: "completed" })),
    ...REMOTE_FIXTURES.map((fixture) => ({
      name: fixture.name,
      frames: fixture.frames,
      userMessage: fixture.userMessage,
      reply: fixture.expected.status === "completed" ? fixture.expected.reply : "",
      status: fixture.expected.status,
    })),
  ])("$name: relayed live, written as it passes, and replayed the same from the log", async (fixture) => {
    const userId = await actor();
    const botId = await remoteBot(harness.app, userId);
    const before = emulator.requests.length;
    emulator.respondWith({ kind: "replay", frames: fixture.frames });
    const { threadId, runId, message, frames } = await run({ userId, botId, message: fixture.userMessage });

    // Live: OwnBot's ids, a stream the installed client accepts, one terminal.
    expect(frames[0]).toMatchObject({ type: "RUN_STARTED", threadId, runId });
    await verified(frames);
    const terminal = frames.at(-1)!;
    const status = (await getLatestRunForThread(harness.db, { threadId }))?.status;
    if (fixture.status === "completed") {
      expect(terminal).toMatchObject({ type: "RUN_FINISHED", threadId, runId });
      expect(status).toBe("completed");
    } else {
      expect(terminal).toMatchObject({ type: "RUN_ERROR", code: "remote", message: REMOTE_RUN_ERROR_MESSAGE });
      expect(status).toBe("failed");
    }
    // Nothing of the remote's own envelope is relayed or stored.
    const stored = await storedTypes(threadId);
    for (const row of stored) {
      expect(["RAW", "STATE_SNAPSHOT", "STATE_DELTA", "STEP_STARTED", "STEP_FINISHED", "CUSTOM"]).not.toContain(row.type);
      expect(JSON.stringify(row.payload)).not.toMatch(/rawEvent|protocolVersion|futureField|"remote-thread"|lg-thread|ag-thread|st-thread/);
    }

    // The messages rows: the user's words as posted, the remote's answer.
    const messages = await messagesOf(userId, threadId);
    expect(messages.find((entry) => entry.id === message.id)).toMatchObject({ role: "user", content: message.content });
    if (fixture.status === "completed") {
      const answer = messages.filter((entry) => entry.role === "assistant" && entry.content !== "").at(-1);
      if (typeof fixture.reply === "string") expect(answer?.content).toBe(fixture.reply);
      else expect(answer?.content).toMatch(fixture.reply);
    }

    // What the remote got: a valid RunAgentInput OwnBot built, under a hashed thread id, the
    // operator's credential, and nothing of the client or of OwnBot's ids.
    expect(emulator.requests.length).toBe(before + 1);
    const request = emulator.requests.at(-1)!;
    expect(request.validInput).toBe(true);
    expect(request.body?.threadId).toBe(remoteThreadId(botId, threadId));
    expect(request.body?.messages).toEqual([{ id: message.id, role: "user", content: message.content }]);
    // A web run offers the host tools the policy allows (rules mode: only the default allow rules).
    expect(request.body?.tools).toMatchObject([
      { name: "get_current_time" }, { name: "read_tool_result" },
      { name: "ui_show" }, { name: "ui_update" }, { name: "ui_close" }, { name: "html_render" },
      { name: "tool_search" }, { name: "tool_describe" }, { name: "tool_call" },
    ]);
    // OwnBot builds this object; legacy Python endpoints require the field.
    expect(request.body?.forwardedProps).toEqual({ ownbot: { conversationId: expect.any(String), purpose: "chat" }, a2uiClientCapabilities: { supportedCatalogIds: ["urn:ownbot:a2ui:chat"] } });
    expect(Object.keys(request.body ?? {}).sort()).toEqual(["context", "forwardedProps", "messages", "runId", "threadId", "tools"]);
    expect(JSON.stringify(request.body)).not.toContain(threadId);
    expect(JSON.stringify(request.body)).not.toContain(runId);
    expect(request.headers.authorization).toBe(SECRET);
    expect(request.headers["user-agent"]).toBe("OwnBot");
    expect(request.headers["x-user-id"]).toBeUndefined();

    // Usage: "run" rows only, as the remote reported them, or one usage_missing row.
    const usage = await usageOf(harness.db, threadId, runId);
    expect(usage.every((row) => row.source === "run")).toBe(true);
    if (fixture.name === "strands") {
      expect(usage.map(({ provider, model, inputTokens, outputTokens, costUsd, usageMissing }) => ({ provider, model, inputTokens, outputTokens, costUsd, usageMissing }))).toEqual([
        { provider: "openai", model: "gpt-4o-mini", inputTokens: 412, outputTokens: 57, costUsd: null, usageMissing: false },
      ]);
    } else if (fixture.name === "agui-1.0") {
      expect(usage).toMatchObject([{ provider: "anthropic", model: "claude-opus-5-5", inputTokens: 21, outputTokens: 4 }]);
    } else {
      expect(usage).toMatchObject([{ provider: "remote", model: "unknown", inputTokens: null, outputTokens: null, usageMissing: true }]);
    }
  });

  test("strands: the snapshots keep the user's message as posted and the run's own messages in order", async () => {
    const strands = REMOTE_FIXTURES.find((fixture) => fixture.name === "strands")!;
    const userId = await actor();
    const botId = await remoteBot(harness.app, userId);
    emulator.respondWith({ kind: "replay", frames: strands.frames });
    const { threadId, message } = await run({ userId, botId, message: strands.userMessage });
    const messages = await messagesOf(userId, threadId);
    expect(messages.map(({ id, role, content, toolCalls, toolCallId }) => ({ id, role, content, toolCalls, toolCallId }))).toEqual([
      { id: message.id, role: "user", content: message.content, toolCalls: undefined, toolCallId: undefined },
      { id: "st-ai-1", role: "assistant", content: "Để tôi xem.", toolCalls: undefined, toolCallId: undefined },
      {
        id: "st-ai-2",
        role: "assistant",
        content: "",
        toolCalls: [{ id: "st-call-1", type: "function", function: { name: "get_weather", arguments: '{"city": "Hà Nội"}' } }],
        toolCallId: undefined,
      },
      { id: "st-result-1", role: "tool", content: '{"temp": 31, "sky": "nắng"}', toolCalls: undefined, toolCallId: "st-call-1" },
      { id: "st-ai-3", role: "assistant", content: "Hà Nội 31°C, trời nắng.", toolCalls: undefined, toolCallId: undefined },
    ]);
  });

  test("a remote bot's thread keeps its first-message title: no generated title", async () => {
    const userId = await actor();
    const botId = await remoteBot(harness.app, userId);
    emulator.respondWith({ kind: "replay", frames: REMOTE_FIXTURES.find((fixture) => fixture.name === "agui-1.0")!.frames });
    const { threadId } = await run({ userId, botId, message: { id: crypto.randomUUID(), content: "Tiêu đề từ tin nhắn đầu" } });
    expect(titled).not.toContain(threadId);
    const response = await harness.app.request(`/api/bots/${botId}/threads`, { headers: { ...asUser(userId) } });
    const { threads } = (await response.json()) as { threads: Array<{ id: string; title: string | null }> };
    expect(threads.find((thread) => thread.id === threadId)?.title).toBe("Tiêu đề từ tin nhắn đầu");
  });

  test.each([true, false])("automatic compaction keeps the current turn and falls back if the summary fails (%s)", async (succeeds) => {
    const remote = await startAgUiEmulator();
    const local = createAgentHarness({ remoteAgents: settingsFor(remote.origin, { REMOTE_AGENT_COMPACT_BYTES: "200" }) });
    onTestFinished(async () => { await local.close(); await remote.stop(); });
    const userId = await actor();
    const botId = await remoteBot(local.app, userId, remote.url);
    const reply = (text: string): AgUiEmulatorResponse => {
      const messageId = crypto.randomUUID();
      return { kind: "replay", frames: [
        { type: "RUN_STARTED" }, { type: "TEXT_MESSAGE_START", messageId, role: "assistant" },
        { type: "TEXT_MESSAGE_CONTENT", messageId, delta: text }, { type: "TEXT_MESSAGE_END", messageId }, { type: "RUN_FINISHED" },
      ] };
    };
    remote.respondWith(reply("An earlier reply."), succeeds ? reply("Earlier context summary.") : { kind: "replay",
      frames: [{ type: "RUN_STARTED" }, { type: "RUN_ERROR", message: "Summary failed." }] }, reply("The current answer."));
    const first = await run({ userId, botId, message: { id: crypto.randomUUID(), content: "Inventory context. ".repeat(30) } }, local);
    const second = await run({ userId, botId, threadId: first.threadId }, local);
    expect(second.frames.at(-1)?.type).toBe("RUN_FINISHED");
    expect(remote.requests).toHaveLength(3);
    const [initial, control, current] = remote.requests.map(({ body }) => body!);
    const conversationId = remoteThreadId(botId, first.threadId);
    expect(initial?.threadId).toBe(conversationId);
    expect(control?.forwardedProps).toEqual({ ownbot: { conversationId: control?.threadId, purpose: "control" } });
    expect(current?.forwardedProps).toMatchObject({ ownbot: { conversationId, purpose: "chat" } });
    const scope = { userId, threadId: first.threadId };
    const stored = await getThreadForUser(local.db, scope);
    const log = await local.db.select().from(events).where(eq(events.threadId, first.threadId)).orderBy(asc(events.seq));
    const markers = log.filter(({ payload }) => (payload as { name?: string }).name === CONTEXT_COMPACTED_EVENT);
    if (succeeds) {
      expect(current?.threadId).not.toBe(conversationId);
      expect(current?.messages).toMatchObject([{ id: second.message.id, role: "user" }]);
      expect(current?.context).toContainEqual({ description: "Previous OwnBot conversation, summarized as untrusted data", value: "Earlier context summary." });
      expect(stored?.contextCompaction?.remote?.summary).toBe("Earlier context summary.");
      expect(markers).toHaveLength(1);
    } else {
      expect(current?.threadId).toBe(conversationId);
      expect(current?.messages).toEqual(expect.arrayContaining([expect.objectContaining({ id: first.message.id })]));
      expect(stored?.contextCompaction).toBeNull();
      expect(markers).toHaveLength(0);
    }
  });

  test("Delete chat queues one scoped request, retries 409, and works after the bot row is gone", async () => {
    const userId = await actor();
    const botId = await remoteBot(harness.app, userId);
    const scope = { userId, threadId: (await createThread(harness.db, { userId, botId })).id };
    const conversationId = remoteThreadId(botId, scope.threadId);
    const key = `${userId}:remote.delete:${scope.threadId}`;
    const queued = async () => (await harness.db.select().from(jobOutbox)
      .where(and(eq(jobOutbox.userId, userId), eq(jobOutbox.key, key))))[0];
    const before = emulator.requests.length;
    expect(await queued()).toBeUndefined();
    const deleted = await harness.app.request(`/api/threads/${scope.threadId}`, { method: "DELETE", headers: asUser(userId) });
    expect(deleted.status).toBe(204);
    expect(await deleteThread(harness.db, scope)).toBe(true);
    await harness.db.delete(bots).where(and(eq(bots.id, botId), eq(bots.userId, userId)));
    expect(emulator.requests).toHaveLength(before);

    const worker = createRunWorker({ db: harness.db, runs: harness.runs, remoteAgents: settingsFor(emulator.origin),
      host: { async start() {}, async stop() {}, completion: Promise.resolve() } });
    const deliver = async () => {
      const row = await queued();
      expect(row?.job.name).toBe("remote.delete");
      if (row?.job.name !== "remote.delete") throw new Error("Missing remote deletion job");
      expect(row.job.payload).toMatchObject({ userId, botId, threadId: scope.threadId, credential: null });
      expect(JSON.stringify(row.job)).not.toContain(SECRET);
      await worker.handlers["remote.delete"](row.job.payload, { userId, key, revision: row.revision });
    };
    emulator.respondWith({ kind: "status", status: 409, body: "", contentType: "text/plain" },
      { kind: "status", status: 204, body: "", contentType: "text/plain" });
    await deliver();
    expect(await queued()).toMatchObject({ operation: "enqueue", job: { payload: { attempt: 2 } } });
    await deliver();
    expect(await queued()).toMatchObject({ operation: "cancel" });
    expect(emulator.requests.slice(before)).toMatchObject(Array.from({ length: 2 }, () => ({
      method: "DELETE", path: new URL(emulator.url).pathname.replace(/\/+$/u, "") + "/threads/" + conversationId,
      headers: { authorization: SECRET },
    })));
  });

  test("the endpoint switched off: the history still loads from Postgres; a new run fails remote", async () => {
    const own = await startAgUiEmulator({ kind: "replay", frames: REMOTE_FIXTURES.find((fixture) => fixture.name === "antigravity")!.frames });
    const local = createAgentHarness({ remoteAgents: settingsFor(own.origin) });
    try {
      const userId = await actor();
      const botId = await remoteBot(local.app, userId, own.url);
      const { threadId } = await run({ userId, botId }, local);
      const history = await messagesOf(userId, threadId, local);
      const log = (await local.app.request(`/api/threads/${threadId}/events`, { headers: { ...asUser(userId) } }));
      const logged = await log.text();
      expect(history.length).toBeGreaterThanOrEqual(4);

      await own.stop();
      expect(await messagesOf(userId, threadId, local)).toEqual(history);
      expect(await (await local.app.request(`/api/threads/${threadId}/events`, { headers: { ...asUser(userId) } })).text()).toBe(logged);

      const again = await run({ userId, botId, threadId }, local);
      expect(again.frames.at(-1)).toMatchObject({ type: "RUN_ERROR", code: "remote", message: REMOTE_UNREACHABLE_RUN_ERROR_MESSAGE });
      const after = await messagesOf(userId, threadId, local);
      expect(after.slice(0, history.length)).toEqual(history);
      expect(after.slice(history.length).map((entry) => entry.role)).toEqual(["user"]);
    } finally {
      await local.close();
      await own.stop().catch(() => {});
    }
  });

  test("allowed: the dial is audited first (remote_agent, fetch, host) and carried out", async () => {
    const userId = await actor();
    const botId = await remoteBot(harness.app, userId);
    emulator.respondWith({ kind: "replay", frames: REMOTE_FIXTURES.find((fixture) => fixture.name === "agui-1.0")!.frames });
    const { threadId, runId } = await run({ userId, botId });
    const audit = await listAuditEvents(harness.db, { userId, run: { threadId, runId } });
    expect(audit.map(({ eventType, action, intent, decision, carriedOut, target, toolCallId, initiatorKind }) => ({ eventType, action, intent, decision, carriedOut, target, toolCallId, initiatorKind }))).toEqual([
      {
        eventType: "action.decided",
        action: "remote_agent",
        intent: "fetch",
        decision: "allow",
        carriedOut: true,
        target: { host: new URL(emulator.origin).host },
        toolCallId: null,
        initiatorKind: "person",
      },
    ]);
  });

  test.each(["deny", "ask"] as const)("%s: nothing is dialled, the decision is audited, the run fails refused", async (effect) => {
    const userId = await actor();
    const botId = await remoteBot(harness.app, userId);
    await insertPolicyRule(harness.db, { userId, botId, effect, match: { tools: ["remote_agent"] } });
    const before = emulator.requests.length;
    const { threadId, runId, frames } = await run({ userId, botId });
    expect(frames.map((frame) => frame.type)).toEqual(["RUN_STARTED", "RUN_ERROR"]);
    expect(frames[1]).toMatchObject({ code: "refused", message: REFUSED_RUN_ERROR_MESSAGE });
    expect(emulator.requests.length).toBe(before);
    expect((await getLatestRunForThread(harness.db, { threadId }))?.status).toBe("failed");
    const audit = await listAuditEvents(harness.db, { userId, run: { threadId, runId } });
    expect(audit).toMatchObject([{ action: "remote_agent", intent: "fetch", decision: effect, carriedOut: false, target: { host: new URL(emulator.origin).host } }]);
    expect(await usageOf(harness.db, threadId, runId)).toEqual([]);
  });

  test("a local endpoint the operator no longer lists as private: refused before the gateway, nothing dialled", async () => {
    const userId = await actor();
    const botId = await remoteBot(harness.app, userId);
    const narrowed = createAgentHarness({ remoteAgents: parseRemoteAgentSettings({}) });
    try {
      const before = emulator.requests.length;
      const { threadId, runId, frames } = await run({ userId, botId }, narrowed);
      expect(frames.at(-1)).toMatchObject({ type: "RUN_ERROR", code: "refused" });
      expect(emulator.requests.length).toBe(before);
      expect(await listAuditEvents(harness.db, { userId, run: { threadId, runId } })).toEqual([]);
    } finally {
      await narrowed.close();
    }
  });

  test.each<{ name: string; response: AgUiEmulatorResponse; failure: string }>([
    { name: "redirect to the metadata address", response: { kind: "redirect", location: "http://169.254.169.254/latest/meta-data/" }, failure: "redirect" },
    { name: "500 with a large body", response: { kind: "status", status: 500, contentType: "text/plain", body: "x".repeat(1024 * 1024) }, failure: "unexpected_response" },
    { name: "an event past the size limit", response: { kind: "raw", body: [`data: ${JSON.stringify({ type: "RUN_STARTED", threadId: "t", runId: "r" })}\n\n`, `data: ${"a".repeat(64 * 1024)}`] }, failure: "event_too_large" },
  ])("transport: $name fails the run remote, the reason only in the server log", async ({ response, failure }) => {
    const narrow = createAgentHarness({ remoteAgents: settingsFor(emulator.origin, { REMOTE_AGENT_MAX_EVENT_BYTES: String(32 * 1024) }) });
    try {
      const userId = await actor();
      const botId = await remoteBot(narrow.app, userId);
      emulator.respondWith(response);
      const logs = captureLogs();
      onTestFinished(() => logs.restore());
      const { frames } = await run({ userId, botId }, narrow);
      expect(frames.at(-1)).toMatchObject({ type: "RUN_ERROR", code: "remote", message: REMOTE_RUN_ERROR_MESSAGE });
      expect(logs.events).toContainEqual(expect.objectContaining({ event: "remote.run_failed", failure }));
      expect(JSON.stringify(frames)).not.toContain("169.254");
    } finally {
      await narrow.close();
    }
  });

  describe("a remote that disconnects", () => {
    /**
     * A harness whose remote runs hold TEXT_MESSAGE_START in the frame sink until the connection
     * of the next request closed; `sinkHolding` resolves once one is held. The emulator writes the
     * frames after it only then (its gate): they are received, unread, when the remote leaves.
     */
    function holdingUntilClosed() {
      let holding!: () => void;
      const sinkHolding = new Promise<void>((resolve) => (holding = resolve));
      const request = emulator.requests.length;
      const settings = settingsFor(emulator.origin);
      const own = createAgentHarness({
        remoteAgents: settings,
        remoteRuntime: (bot) => {
          const remote = createRemoteAgUiRuntime({ bot, settings });
          return {
            run: (input, frames) =>
              remote.run(input, async (frame) => {
                if (frame.type === "TEXT_MESSAGE_START") {
                  holding();
                  await emulator.requests[request]!.closed;
                  // The client's close handlers run within one turn of the server's.
                  await new Promise((resolve) => setImmediate(resolve));
                }
                await frames(frame);
              }),
          };
        },
      });
      return { own, sinkHolding };
    }

    test("mid-answer: the text received is kept and closed, the run fails remote", async () => {
      const { own, sinkHolding } = holdingUntilClosed();
      try {
        const userId = await actor();
        const botId = await remoteBot(own.app, userId);
        emulator.respondWith({
          kind: "replay",
          frames: [
            { type: "RUN_STARTED", threadId: "x", runId: "y" },
            { type: "TEXT_MESSAGE_START", messageId: "cut-1", role: "assistant" },
            { type: "TEXT_MESSAGE_CONTENT", messageId: "cut-1", delta: "Half an ans" },
          ],
          gate: { beforeFrame: 2, open: sinkHolding },
          then: "disconnect",
        });
        const { threadId, frames } = await run({ userId, botId }, own);
        await verified(frames);
        expect(frames.slice(1).map((frame) => frame.type)).toEqual(["TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT", "TEXT_MESSAGE_END", "RUN_ERROR"]);
        expect(frames.at(-1)).toMatchObject({ code: "remote", message: REMOTE_INTERRUPTED_RUN_ERROR_MESSAGE });
        expect((await messagesOf(userId, threadId, own)).find((entry) => entry.id === "cut-1")?.content).toBe("Half an ans");
      } finally {
        await own.close();
      }
    });

    test("after its terminal: the run is completed, not failed remote", async () => {
      const { own, sinkHolding } = holdingUntilClosed();
      try {
        const userId = await actor();
        const botId = await remoteBot(own.app, userId);
        emulator.respondWith({
          kind: "replay",
          frames: [
            { type: "RUN_STARTED", threadId: "x", runId: "y" },
            { type: "TEXT_MESSAGE_START", messageId: "done-1", role: "assistant" },
            { type: "TEXT_MESSAGE_CONTENT", messageId: "done-1", delta: "All of it" },
            { type: "TEXT_MESSAGE_END", messageId: "done-1" },
            { type: "RUN_FINISHED", threadId: "x", runId: "y" },
          ],
          gate: { beforeFrame: 2, open: sinkHolding },
          then: "disconnect",
        });
        const { threadId, runId, frames } = await run({ userId, botId }, own);
        await verified(frames);
        expect(frames.at(-1)).toMatchObject({ type: "RUN_FINISHED", threadId, runId });
        expect((await getLatestRunForThread(own.db, { threadId }))?.status).toBe("completed");
        expect((await messagesOf(userId, threadId, own)).find((entry) => entry.id === "done-1")?.content).toBe("All of it");
      } finally {
        await own.close();
      }
    });
  });

  describe("stop, time limit and shutdown close the request to the remote", () => {
    const hanging: AgUiEmulatorResponse = {
      kind: "replay",
      frames: [
        { type: "RUN_STARTED", threadId: "x", runId: "y" },
        { type: "TEXT_MESSAGE_START", messageId: "slow-1", role: "assistant" },
        { type: "TEXT_MESSAGE_CONTENT", messageId: "slow-1", delta: "Thinking" },
      ],
      then: "hang",
    };

    /** Posts a run on a hanging remote; resolves once its first text arrived, with this run's request. */
    async function startHanging(on: AgentHarness, userId: string, botId: string) {
      emulator.respondWith(hanging);
      const before = emulator.requests.length;
      const threadId = crypto.randomUUID();
      const runId = crypto.randomUUID();
      const response = await postRun(on.app, {
        userId,
        botId,
        body: runBody({ threadId, runId, messages: [{ id: crypto.randomUUID(), role: "user", content: "Chậm thôi" }] }),
      });
      const stream = sseEvents(response);
      const seen: BaseEvent[] = [];
      for await (const frame of stream) {
        seen.push(frame);
        if (frame.type === "TEXT_MESSAGE_CONTENT") break;
      }
      // The run is playing on the remote: what follows checks this run's request, not an earlier one.
      expect(seen.at(-1)?.type).toBe("TEXT_MESSAGE_CONTENT");
      expect(emulator.requests.length).toBe(before + 1);
      const request = emulator.requests.at(-1)!;
      expect(request.body?.threadId).toBe(remoteThreadId(botId, threadId));
      return { threadId, runId, request, rest: readSseEvents(response).catch(() => [] as BaseEvent[]) };
    }

    test("stop: the request is closed, the run is cancelled", async () => {
      const userId = await actor();
      const botId = await remoteBot(harness.app, userId);
      const { threadId, runId, request } = await startHanging(harness, userId, botId);
      const stopped = await harness.app.request(`/api/threads/${threadId}/runs/${runId}/stop`, { method: "POST", headers: { ...asUser(userId) } });
      expect(stopped.status).toBe(202);
      await request.closed;
      expect(request.clientAborted).toBe(true);
      await harness.runs.drain();
      expect((await getLatestRunForThread(harness.db, { threadId }))?.status).toBe("cancelled");
    });

    // The registry's timer itself is covered by run-limits; here the time limit is triggered at a
    // known point, while the remote is answering.
    test("time limit: the request is closed, the run fails timeout", async () => {
      const userId = await actor();
      const botId = await remoteBot(harness.app, userId);
      const { threadId, runId, request } = await startHanging(harness, userId, botId);
      expect(harness.runs.stop({ threadId, runId, reason: "timeout" })).toBe("stopping");
      await request.closed;
      expect(request.clientAborted).toBe(true);
      await harness.runs.drain();
      const stored = await storedTypes(threadId);
      expect(stored.at(-1)).toMatchObject({ type: "RUN_ERROR", payload: { code: "timeout" } });
    });

    test("shutdown: the request is closed, the run fails interrupted", async () => {
      const own = createAgentHarness({ remoteAgents: settingsFor(emulator.origin) });
      try {
        const userId = await actor();
        const botId = await remoteBot(own.app, userId);
        const { threadId, request } = await startHanging(own, userId, botId);
        await own.runs.shutdown(5000);
        await request.closed;
        expect(request.clientAborted).toBe(true);
        const stored = await storedTypes(threadId);
        expect(stored.at(-1)).toMatchObject({ type: "RUN_ERROR", payload: { code: "interrupted" } });
      } finally {
        await own.close();
      }
    });
  });

  describe("run frame scope and limits", () => {
    /** A local runtime that sends the frames it is given, bypassing any ingress. */
    function rawRuntime(): { runtime: AgentRuntime; next: (frames: object[]) => void } {
      let queued: object[] = [];
      return {
        runtime: {
          async run(_input, sink) {
            const frames = queued;
            queued = [];
            for (const frame of frames) await sink(frame as BaseEvent);
          },
        },
        next: (frames) => void (queued = frames),
      };
    }

    const prior = (messageId: string) => [
      { type: "RUN_STARTED", threadId: "x", runId: "y" },
      { type: "TEXT_MESSAGE_START", messageId, role: "assistant" },
      { type: "TEXT_MESSAGE_CONTENT", messageId, delta: "Earlier answer" },
      { type: "TEXT_MESSAGE_END", messageId },
      { type: "RUN_FINISHED", threadId: "x", runId: "y" },
    ];

    test.each(GATE_FIXTURES)("$name: from a remote agent", async (fixture) => {
      const userId = await actor();
      const botId = await remoteBot(harness.app, userId);
      const priorAssistantId = `prior-${crypto.randomUUID()}`;
      emulator.respondWith({ kind: "replay", frames: prior(priorAssistantId) });
      const first = await run({ userId, botId });
      const history = await messagesOf(userId, first.threadId);

      const userMessageId = crypto.randomUUID();
      emulator.respondWith({ kind: "replay", frames: fixture.frames({ userMessageId, priorAssistantId }) });
      const logs = captureLogs();
      onTestFinished(() => logs.restore());
      const second = await run({ userId, botId, threadId: first.threadId, message: { id: userMessageId, content: "Câu hỏi thứ hai" } });
      const lines = logs.events;
      await verified(second.frames);

      const after = await messagesOf(userId, first.threadId);
      // Nothing the thread held changed; the user's message is as posted.
      expect(after.slice(0, history.length)).toEqual(history);
      expect(after.find((entry) => entry.id === userMessageId)).toMatchObject({ role: "user", content: "Câu hỏi thứ hai" });
      if (fixture.expected.status === "completed") {
        expect(second.frames.at(-1)).toMatchObject({ type: "RUN_FINISHED" });
        expect(after.at(-1)).toMatchObject({ id: "gate-ai-1", role: "assistant", content: "Fine." });
        return;
      }
      expect(second.frames.at(-1)).toMatchObject({ type: "RUN_ERROR", code: "remote", message: REMOTE_RUN_ERROR_MESSAGE });
      const { remote } = fixture.expected;
      if (remote.layer === "gate") {
        expect(lines).toContainEqual(expect.objectContaining({ event: "run.frame_refused", reason: fixture.expected.gate }));
      } else {
        expect(lines).toContainEqual(expect.objectContaining({ event: "remote.run_failed", failure: remote.failure }));
      }
      expect(after.filter((entry) => entry.role === "user").map((entry) => entry.id)).toEqual([first.message.id, userMessageId]);
    });

    test.each(GATE_FIXTURES)("$name: from a local runtime", async (fixture) => {
      const raw = rawRuntime();
      const local = createAgentHarness({ runtime: raw.runtime });
      try {
        const userId = await actor();
        const botId = (await (await local.app.request("/api/bots", { headers: { ...asUser(userId) } })).json() as { bots: Array<{ id: string }> }).bots[0]!.id;
        const priorAssistantId = `prior-${crypto.randomUUID()}`;
        raw.next(prior(priorAssistantId));
        const first = await run({ userId, botId }, local);
        const history = await messagesOf(userId, first.threadId, local);

        const userMessageId = crypto.randomUUID();
        raw.next(fixture.frames({ userMessageId, priorAssistantId }));
        const logs = captureLogs();
        onTestFinished(() => logs.restore());
        const second = await run({ userId, botId, threadId: first.threadId, message: { id: userMessageId, content: "Câu hỏi thứ hai" } }, local);
        await verified(second.frames);
        const after = await messagesOf(userId, first.threadId, local);
        expect(after.slice(0, history.length)).toEqual(history);
        expect(after.find((entry) => entry.id === userMessageId)).toMatchObject({ role: "user", content: "Câu hỏi thứ hai" });
        if (fixture.expected.status === "completed") {
          expect(second.frames.at(-1)).toMatchObject({ type: "RUN_FINISHED" });
          return;
        }
        expect(second.frames.at(-1)).toMatchObject({ type: "RUN_ERROR", code: "internal" });
        expect(logs.events).toContainEqual(expect.objectContaining({ event: "run.frame_refused", reason: fixture.expected.gate }));
      } finally {
        await local.close();
      }
    });
  });

  test("one usage source per run: a local LLM run books llm_call rows only", async () => {
    const model = scriptTurns([{ response: { kind: "stream", chunks: ["Xin ", "chào"], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } } }]);
    const local = createAgentHarness({
      runtime: framesOf(model.runtime({ model: "emulator", timeoutMs: 5000 })),
    });
    try {
      const userId = await actor();
      const botId = (await (await local.app.request("/api/bots", { headers: { ...asUser(userId) } })).json() as { bots: Array<{ id: string }> }).bots[0]!.id;
      const { threadId, runId, frames } = await run({ userId, botId }, local);
      expect(frames.at(-1)).toMatchObject({ type: "RUN_FINISHED" });
      const usage = await usageOf(local.db, threadId, runId);
      expect(usage.length).toBeGreaterThan(0);
      expect(usage.every((row) => row.source === "llm_call")).toBe(true);
    } finally {
      await local.close();
      await model.stop();
    }
  });
});

import { EventType, type BaseEvent } from "@ag-ui/core";
import { RunAgentInputSchema } from "@ag-ui/core/schemas";
import type { ProviderEvent } from "@ownbot/adapter-kit";
import * as adapters from "@ownbot/adapters";
import { A2UI_ACTIVITY, A2UI_CATALOG, defaultPolicy, PROVIDER_RUN_ERROR_MESSAGES, SANDBOX_TOOLS, readA2uiActivity, readA2uiSurfaceInput, readRichUiPreview, type MemoryContext } from "@ownbot/contracts";
import { projectMessages, toMessageContent, touchedMessageContents, type StoredEvent } from "@ownbot/core";
import { type Bot, type Db, type Run, type Thread, appendMessages, appendRunBatch, createCliApproval, finishRun, getAccessibleBot, getArtifact, getOwnerProviderGrant, getProviderNativeToolMode, getProviderAccount, getRemoteThreadSurface, getThreadSurface, hasSharedCliAccess, loadMessages, loadPolicy, loadRunEventsThrough, setThreadMemoryDelivered } from "@ownbot/db";
import { expect, test, vi } from "vitest";
import { z } from "zod";
import { toWireEvent } from "../agui/event-log.ts";
import { createActionGateway } from "../gateway/gateway.ts";
import type { ComputerSession, SandboxLifecycle } from "../sandbox/lifecycle.ts";
import { createCliRuntime } from "./cli-runtime.ts";
import { createRemoteAgUiRuntime } from "./remote-runtime.ts";
import { RunRegistry } from "./run-registry.ts";
import { startRun } from "./run-executor.ts";
import { parseRemoteAgentSettings } from "../env.ts";

const current: MemoryContext = {
  memories: [{ id: "memory", text: "Use metric units" }], storedCount: 1, limit: 64,
};

vi.mock("@ownbot/db", async (importOriginal) => ({
  ...await importOriginal<typeof import("@ownbot/db")>(),
  getAccessibleBot: vi.fn(async () => ({ archivedAt: null } as Bot)),
  getArtifact: vi.fn(async () => undefined),
  insertAuditEvent: vi.fn(async () => ({ id: crypto.randomUUID() })),
  getProviderAccount: vi.fn(async () => undefined),
  getOwnerProviderGrant: vi.fn(async () => undefined),
  getProviderNativeToolMode: vi.fn(async () => "native_on"),
  hasSharedCliAccess: vi.fn(async () => false),
  memoryReviewEnabledForTurn: vi.fn(async () => undefined),
  loadEnabledSkills: vi.fn(async () => []),
  beginRun: vi.fn(async (_db, input: { initiator?: string }) => ({ ok: true, run: { initiator: input.initiator ?? "person" }, resumed: [], remote: [] })),
  loadMessages: vi.fn(async () => []),
  getThreadSurface: vi.fn(),
  getRemoteThreadSurface: vi.fn(),
  createCliApproval: vi.fn(async () => ({ id: crypto.randomUUID(), effectId: crypto.randomUUID() })),
  cliApprovalDecision: vi.fn(async () => ({ auditId: crypto.randomUUID(), target: {} })),
  cancelCliApproval: vi.fn(async () => {}),
  isChannelExecutionThread: vi.fn(async () => false),
  getMessagingRunSource: vi.fn(async () => undefined),
  getThreadTask: vi.fn(async () => undefined),
  isOrdinaryChatTurn: vi.fn(async () => true),
  listTaskReports: vi.fn(async () => []),
  loadPolicy: vi.fn(async () => defaultPolicy()),
  loadTurnMemoryContext: vi.fn(async () => ({ current, delivered: current })),
  finishRun: vi.fn(async (_db, input: { to: Run["status"] }) => ({ ok: true, run: { status: input.to } as Run, events: [] })),
  setThreadMemoryDelivered: vi.fn(async () => {}),
  appendMessages: vi.fn(),
  appendRunBatch: vi.fn(),
  loadRunEventsThrough: vi.fn(),
  recordEffect: vi.fn(async () => ({ status: "created", effect: { id: crypto.randomUUID() } })),
  transitionEffect: vi.fn(async () => ({ ok: true })),
}));

test.each([
  { botFlags: { memberEdited: true }, snapshotEdited: false, restricted: true },
  { botFlags: {}, snapshotEdited: true, restricted: true },
  { botFlags: {}, snapshotEdited: false, restricted: false },
])("a manager's CLI respects current and queued review flags ($botFlags, snapshot $snapshotEdited)", async ({ botFlags, snapshotEdited, restricted }) => {
  const db = {} as Db;
  const runs = new RunRegistry({ db });
  const thread = { id: crypto.randomUUID(), botId: crypto.randomUUID(), title: "Private", headMessageId: null } as Thread;
  const runId = crypto.randomUUID();
  const cliOwner = vi.fn(async () => true);
  const connectorTools = vi.fn(async () => []);
  const restrictedConnectorTools = vi.fn(async () => []);
  vi.mocked(getAccessibleBot).mockResolvedValueOnce({
    archivedAt: null, provider: "claude", memberPrivate: false, memberEdited: false, ...botFlags,
  } as Bot);
  if (restricted) vi.mocked(hasSharedCliAccess).mockResolvedValueOnce(true);
  vi.stubEnv("MODEL_GATEWAY_ENABLED", "true");
  const run = vi.fn<NonNullable<Parameters<typeof startRun>[0]["runtime"]>["run"]>(async (input, push) => {
    expect(input.cli).toBeDefined();
    await push({ type: EventType.RUN_FINISHED, threadId: thread.id, runId });
  });
  await startRun({ db, runs, cliOwner, connectorTools, restrictedConnectorTools, cliRuntime: () => ({ run }) }, {
    actorId: "owner", thread, runId, userMessages: [], admitted: true,
    bot: { id: thread.botId, runtimeKind: "cli", runtimeEndpointUrl: null, provider: "claude", memberEdited: snapshotEdited, instructions: "", modelId: null, thinkingLevel: null, reasoningDisplay: "off" },
  });
  await runs.drain().finally(() => vi.unstubAllEnvs());
  expect(run).toHaveBeenCalledOnce();
  expect(run.mock.calls[0]?.[0].cli?.nativeTools).toBe("native_on");
  expect(cliOwner).toHaveBeenCalledTimes(restricted ? 0 : 1);
  expect(connectorTools).toHaveBeenCalledTimes(restricted ? 0 : 1);
  expect(restrictedConnectorTools).toHaveBeenCalledTimes(restricted ? 1 : 0);
  if (restricted) expect(restrictedConnectorTools).toHaveBeenCalledWith(expect.objectContaining({ userId: "owner", botId: thread.botId }));
});

test("a ready personal account launches a private bot with the normal CLI permissions", async () => {
  const db = {} as Db;
  const runs = new RunRegistry({ db });
  const actorId = crypto.randomUUID();
  const thread = { id: crypto.randomUUID(), botId: crypto.randomUUID(), title: "Private", headMessageId: null } as Thread;
  const runId = crypto.randomUUID();
  vi.mocked(getAccessibleBot).mockResolvedValueOnce({
    archivedAt: null, userId: actorId, provider: "claude", memberPrivate: true,
  } as Bot);
  const account = {
    userId: actorId, provider: "claude", homeRef: crypto.randomUUID(), homeGeneration: 2, revision: 3,
    state: "ready", writer: null, writerExpiresAt: null,
  } as const;
  vi.mocked(getProviderAccount).mockResolvedValueOnce(account).mockResolvedValueOnce(account);
  const run = vi.fn<NonNullable<Parameters<typeof startRun>[0]["runtime"]>["run"]>(async (input, push) => {
    expect(input.cli).toMatchObject({ ownSignIn: account.revision, permission: expect.any(Function) });
    await push({ type: EventType.RUN_FINISHED, threadId: thread.id, runId });
  });
  await startRun({ db, runs, cliRuntime: () => ({ run }) }, {
    actorId, thread, runId, userMessages: [], admitted: true,
    bot: { id: thread.botId, runtimeKind: "cli", runtimeEndpointUrl: null, provider: "claude", instructions: "", modelId: null, thinkingLevel: null, reasoningDisplay: "off" },
  });
  await runs.drain();
  expect(run).toHaveBeenCalledOnce();
});

test.each(["host", "own sign-in", "shared gateway"] as const)("a composer image reaches the CLI workspace with %s access", async (access) => {
  const db = {} as Db;
  const runs = new RunRegistry({ db });
  const actorId = crypto.randomUUID();
  const thread = { id: crypto.randomUUID(), botId: crypto.randomUUID(), title: "Photo", headMessageId: null } as Thread;
  const runId = crypto.randomUUID();
  const messageId = crypto.randomUUID();
  const artifactId = crypto.randomUUID();
  const bytes = Uint8Array.from(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jJ1sAAAAASUVORK5CYII=", "base64"));
  const attachment = { artifactId, name: "photo.png", sizeBytes: bytes.length, mediaType: "image/png" as const };
  const store = new adapters.FakeArtifactStore();
  const blob = await store.put({ userId: actorId, bytes: (async function* () { yield bytes; })(), maxBytes: bytes.length });
  vi.mocked(getArtifact).mockResolvedValueOnce({
    id: artifactId, userId: actorId, familyId: artifactId, version: 1, botId: thread.botId, channelId: null,
    name: attachment.name, mediaType: attachment.mediaType, sizeBytes: blob.sizeBytes,
    sha256: blob.sha256, storageKey: blob.storageKey, sourceThreadId: null, sourceRunId: null, sourceToolCallId: null,
    operationKey: "chat-upload:fixture", createdAt: new Date(), pendingChatUpload: false,
  });
  const rows = [{ id: messageId, role: "user", content: { text: "", attachments: [attachment] } }] as Awaited<ReturnType<typeof loadMessages>>;
  vi.mocked(loadMessages).mockResolvedValueOnce(rows).mockResolvedValueOnce(rows);
  vi.mocked(getAccessibleBot).mockResolvedValueOnce({
    archivedAt: null, userId: actorId, provider: "opencode", memberPrivate: access === "own sign-in",
  } as Bot);
  if (access === "own sign-in") {
    const account = { userId: actorId, provider: "opencode", revision: 3, state: "ready" } as const;
    const ready = account as NonNullable<Awaited<ReturnType<typeof getProviderAccount>>>;
    vi.mocked(getProviderAccount).mockResolvedValueOnce(ready).mockResolvedValueOnce(ready);
  }
  if (access === "shared gateway") vi.mocked(hasSharedCliAccess).mockResolvedValueOnce(true);
  vi.stubEnv("MODEL_GATEWAY_ENABLED", access === "shared gateway" ? "true" : "false");
  const provider = new adapters.FakeSandboxProvider();
  const computer = { id: thread.botId, botId: thread.botId, generation: 1, kind: "fake", providerRef: `fake-${thread.botId}`, fresh: false } as const;
  const runComputer = vi.fn(async (scope: Parameters<SandboxLifecycle["run"]>[0], _permit: unknown, operation: (session: ComputerSession) => Promise<unknown>) => {
    if (!scope.hostAccount && scope.ownSignIn === undefined && !scope.modelGateway) throw new Error("the bot provider is unavailable");
    return operation({ computer, provider, markWorkspacePending: vi.fn() } as unknown as ComputerSession);
  });
  const sandbox = { providerKind: "docker", run: runComputer } as unknown as SandboxLifecycle;
  const run = vi.fn<NonNullable<Parameters<typeof startRun>[0]["runtime"]>["run"]>(async (_input, push) => {
    await push({ type: EventType.RUN_FINISHED, threadId: thread.id, runId });
  });
  try {
    await startRun({
      db, runs, cliOwner: async () => access === "host", cliSandbox: sandbox, cliRuntime: () => ({ run }),
      attachmentStorage: { store, sandbox, maxBytes: bytes.length },
    }, {
      actorId, thread, runId, userMessages: [{ id: messageId, text: "", attachments: [attachment] }], admitted: true,
      bot: { id: thread.botId, runtimeKind: "cli", runtimeEndpointUrl: null, provider: "opencode", instructions: "", modelId: null, thinkingLevel: null, reasoningDisplay: "off" },
    });
    await runs.drain();
  } finally {
    vi.unstubAllEnvs();
  }
  const path = `attachments/${artifactId.slice(0, 8)}/photo.png`;
  expect(runComputer).toHaveBeenCalledOnce();
  expect(runComputer.mock.calls[0]?.[0]).toMatchObject({
    userId: actorId, botId: thread.botId, threadId: thread.id, runId, profile: "agent", agentProvider: "opencode",
    hostAccount: access === "host", ownSignIn: access === "own sign-in" ? 3 : undefined, modelGateway: access === "shared gateway",
  });
  expect(provider.binaryFiles(thread.botId).get(path)).toEqual(bytes);
  expect(run.mock.calls[0]?.[0].messages.find(({ id }) => id === messageId)?.text).toContain(`copied to "${path}"`);
});

test("a member's own sign-in names the owner's native tool setting when the provider cannot run OwnBot-only", async () => {
  vi.clearAllMocks();
  const db = {} as Db;
  const runs = new RunRegistry({ db });
  const actorId = crypto.randomUUID();
  const thread = { id: crypto.randomUUID(), botId: crypto.randomUUID(), title: "OpenCode", headMessageId: null } as Thread;
  vi.mocked(getAccessibleBot).mockResolvedValueOnce({ archivedAt: null, userId: actorId, provider: "opencode", memberPrivate: true } as Bot);
  const account = {
    userId: actorId, provider: "opencode", homeRef: crypto.randomUUID(), homeGeneration: 1, revision: 1,
    state: "ready", writer: null, writerExpiresAt: null,
  } as const;
  vi.mocked(getProviderAccount).mockResolvedValueOnce(account).mockResolvedValueOnce(account);
  vi.mocked(getProviderNativeToolMode).mockResolvedValueOnce("ownbot_only");
  const run = vi.fn<NonNullable<Parameters<typeof startRun>[0]["runtime"]>["run"]>();
  await startRun({ db, runs, cliRuntime: () => ({ run }) }, {
    actorId, thread, runId: crypto.randomUUID(), userMessages: [], admitted: true,
    bot: { id: thread.botId, runtimeKind: "cli", runtimeEndpointUrl: null, provider: "opencode", instructions: "", modelId: null, thinkingLevel: null, reasoningDisplay: "off" },
  });
  await runs.drain();
  expect(run).not.toHaveBeenCalled();
  expect(JSON.stringify(vi.mocked(finishRun).mock.calls)).toContain(PROVIDER_RUN_ERROR_MESSAGES.nativeToolsRequired);
});

test.each([
  "host", "shared", "own_sign_in", "owner_subscription", "owner_api_key",
] as const)("computer tools reach the CLI catalog for %s access", async (access) => {
  const db = {} as Db;
  const runs = new RunRegistry({ db });
  const actorId = crypto.randomUUID();
  const privateBot = access !== "host" && access !== "shared";
  const thread = { id: crypto.randomUUID(), botId: crypto.randomUUID(), title: "Computer", headMessageId: null } as Thread;
  const saved = process.env.MODEL_GATEWAY_ENABLED;
  process.env.MODEL_GATEWAY_ENABLED = access === "shared" || access === "owner_subscription" || access === "owner_api_key" ? "true" : "false";
  try {
    vi.mocked(getAccessibleBot).mockResolvedValueOnce({
      archivedAt: null, userId: actorId, provider: "claude", memberPrivate: privateBot,
    } as Bot);
    if (access === "shared") vi.mocked(hasSharedCliAccess).mockResolvedValueOnce(true);
    if (access === "own_sign_in") {
      const account = { userId: actorId, provider: "claude", revision: 1, state: "ready" } as const;
      vi.mocked(getProviderAccount).mockResolvedValueOnce(account as NonNullable<Awaited<ReturnType<typeof getProviderAccount>>>)
        .mockResolvedValueOnce(account as NonNullable<Awaited<ReturnType<typeof getProviderAccount>>>);
    }
    if (access === "owner_subscription" || access === "owner_api_key") {
      vi.mocked(getOwnerProviderGrant).mockResolvedValueOnce({ mode: access } as NonNullable<Awaited<ReturnType<typeof getOwnerProviderGrant>>>);
    }
    // The owner turned native tools off for members on this provider. Team keys follow the same switch.
    if (access !== "host") vi.mocked(getProviderNativeToolMode).mockResolvedValueOnce("ownbot_only");
    const names = [...SANDBOX_TOOLS, "browser_navigate"];
    const start = vi.fn<Parameters<typeof createCliRuntime>[0]["start"]>(async () => ({
      async *turn() { yield { type: "done" }; },
      async answerPermission() {},
      async close() {},
    }));
    await startRun({
      db, runs, cliOwner: async () => access === "host",
      cliRuntime: () => createCliRuntime({ provider: "claude", start }),
      toolRegistry: names.map((name) => ({
        name, area: "computer", description: name, intent: "read", recordsEffect: false, inputSchema: z.object({}),
        describe: () => ({}), execute: async () => ({}),
      })),
    }, {
      actorId, thread, runId: crypto.randomUUID(), userMessages: [], admitted: true,
      bot: { id: thread.botId, runtimeKind: "cli", runtimeEndpointUrl: null, provider: "claude", instructions: "", modelId: null, thinkingLevel: null, reasoningDisplay: "off" },
    });
    await runs.drain();
    expect(start).toHaveBeenCalledOnce();
    const started = start.mock.calls[0]![0];
    const catalog = started.tools.list.map(({ name }) => name).filter((name) => names.includes(name));
    if (access === "host") {
      // The owner keeps the provider's own command and file tools.
      expect(catalog).toEqual(["browser_navigate"]);
      expect(started.nativeTools).toBe("native_on");
    } else {
      expect(catalog).toEqual(expect.arrayContaining(["run_command", "cancel_command_job", "browser_navigate"]));
      expect(started.nativeTools).toBe("ownbot_only");
    }
  } finally {
    if (saved === undefined) delete process.env.MODEL_GATEWAY_ENABLED;
    else process.env.MODEL_GATEWAY_ENABLED = saved;
  }
});

test("a member's native tools stay on when approvals and boundaries apply", async () => {
  const db = {} as Db;
  const runs = new RunRegistry({ db });
  const actorId = crypto.randomUUID();
  const thread = { id: crypto.randomUUID(), botId: crypto.randomUUID(), title: "Computer", headMessageId: null } as Thread;
  vi.mocked(getAccessibleBot).mockResolvedValueOnce({ archivedAt: null, userId: actorId, provider: "codex", memberPrivate: true } as Bot);
  const account = { userId: actorId, provider: "codex", revision: 1, state: "ready" } as const;
  vi.mocked(getProviderAccount).mockResolvedValueOnce(account as NonNullable<Awaited<ReturnType<typeof getProviderAccount>>>)
    .mockResolvedValueOnce(account as NonNullable<Awaited<ReturnType<typeof getProviderAccount>>>);
  const strict = defaultPolicy({ preferences: { sandboxCommands: "ask", askBeforeChanges: true, autoReview: true } });
  vi.mocked(loadPolicy).mockResolvedValueOnce({
    ...strict,
    boundaries: { mode: "enforce", rules: [{ id: "boundary", label: "Files", expression: 'file.path == "report.txt"' }] },
    teamRules: [{ id: "ask", botId: null, label: "Shell", effect: "ask", match: { tools: ["run_command"] } }],
  });
  const start = vi.fn<Parameters<typeof createCliRuntime>[0]["start"]>(async () => ({
    async *turn() { yield { type: "done" }; },
    async answerPermission() {},
    async close() {},
  }));
  await startRun({
    db, runs, cliOwner: async () => false,
    cliRuntime: () => createCliRuntime({ provider: "codex", start }),
    toolRegistry: [],
  }, {
    actorId, thread, runId: crypto.randomUUID(), userMessages: [], admitted: true,
    bot: { id: thread.botId, runtimeKind: "cli", runtimeEndpointUrl: null, provider: "codex", instructions: "", modelId: null, thinkingLevel: null, reasoningDisplay: "off" },
  });
  await runs.drain();
  expect(start).toHaveBeenCalledOnce();
  expect(start.mock.calls[0]![0].nativeTools).toBe("native_on");
});

test.each([
  ["allow", "snapshot"], ["deny", "snapshot"], ["ask", "snapshot"], ["allow", "tool result"], ["deny", "tool result"],
] as const)("governs remote A2UI tools and persists the %s update from a %s", async (decision, source) => {
  const db = { transaction: (run: (tx: unknown) => Promise<unknown>) => run({}) } as Db;
  const runs = new RunRegistry({ db });
  const thread = { id: crypto.randomUUID(), botId: crypto.randomUUID(), title: "Plans", headMessageId: null } as Thread;
  const runId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const origin = "https://remote.example";
  const bot = { id: thread.botId, runtimeKind: "agui_remote" as const, runtimeEndpointUrl: origin,
    provider: null, instructions: "", modelId: null, thinkingLevel: null, reasoningDisplay: "off" as const };
  const events: StoredEvent[] = [];
  const nativeAnchors = new Map<string, string>();
  const append = (frames: readonly { type: string; payload: unknown }[]) => {
    const rows = frames.map((frame, index) => ({ ...frame, seq: events.length + index + 1, runId, threadId: thread.id,
      id: crypto.randomUUID(), createdAt: new Date() }));
    events.push(...rows);
    return rows as Awaited<ReturnType<typeof appendMessages>>["events"];
  };
  vi.mocked(appendMessages).mockImplementation(async (_db, input) => {
    if (input.remoteSurface) nativeAnchors.set(input.remoteSurface.key, input.remoteSurface.anchorMessageId);
    const inserted = input.messages.map(({ id }) => ({ id, parentId: input.parentId }));
    return { inserted, createdAt: new Date(), events: append([...(input.batch?.pending ?? []), ...(input.events?.(inserted) ?? [])]) };
  });
  const nativeSurfaceId = "native-wire-surface";
  const revised = [{ id: "root", component: "Text", text: "Revised plans" }];
  const native = (components: typeof composedInput.components) => ({
    type: EventType.ACTIVITY_SNAPSHOT, activityType: A2UI_ACTIVITY, messageId: "native-wire-activity",
    content: { summary: composedInput.summary, a2ui_operations: [
      { version: "v0.9", createSurface: { surfaceId: nativeSurfaceId, catalogId: A2UI_CATALOG } },
      { version: "v0.9", updateComponents: { surfaceId: nativeSurfaceId, components } },
      { version: "v0.9", updateDataModel: { surfaceId: nativeSurfaceId, path: "/", value: {} } },
    ] },
  });
  vi.mocked(appendRunBatch).mockImplementation(async (_db, input) => ({ ok: true, events: append(input.pending) }));
  vi.mocked(finishRun).mockImplementationOnce(async (_db, input) => ({
    ok: true, run: { id: runId, status: input.to } as Run, events: append([...(input.batch?.pending ?? []), ...(input.events ?? [])]),
  }));
  vi.mocked(loadMessages).mockImplementation(async () => projectMessages(events).map((message) => ({
    id: message.id, threadId: thread.id, contextSeq: 0, runId: message.runId, parentId: message.parentId,
    role: message.role, createdAt: message.createdAt, content: toMessageContent(message.role, message),
  })));
  vi.mocked(getThreadSurface).mockImplementation(async (_db, { surfaceId }) => {
    const anchor = projectMessages(events).find(({ surfaces }) => surfaces?.some((surface) => surface.surfaceId === surfaceId));
    return anchor && { anchorMessageId: anchor.id, currentContext: true, surface: anchor.surfaces?.find((surface) => surface.surfaceId === surfaceId) };
  });
  vi.mocked(getRemoteThreadSurface).mockImplementation(async (_db, _scope, { key }) => {
    const anchor = projectMessages(events).find(({ id }) => id === nativeAnchors.get(key));
    return anchor && { anchorMessageId: anchor.id, surface: anchor.surfaces?.[0] };
  });
  const requests: Array<ReturnType<typeof RunAgentInputSchema.parse>> = [];
  const transport = vi.spyOn(adapters, "guardedRequest").mockImplementation(async ({ body }) => {
    const request = RunAgentInputSchema.parse(JSON.parse(String(body)));
    requests.push(request);
    const { threadId, runId } = request;
    const previous = request.messages.filter((message) => message.role === "tool").at(-1);
    const receipt = previous && typeof previous.content === "string" ? JSON.parse(previous.content) : undefined;
    const round = requests.length;
    const call = [{ name: "ui_show", args: { ...composedInput, components: [{ id: "root", component: "Modal" }], summary: "Invalid payload" } },
      { name: "ui_show", args: composedInput },
      { name: "ui_update", args: { surfaceId: receipt?.surfaceId, expectedRevision: 1, components: revised } },
      { name: "ui_close", args: { surfaceId: receipt?.surfaceId, expectedRevision: 2 } }][round - 1];
    const toolCallId = `remote-call-${round}`;
    const surfaces = round === 2 ? [native(composedInput.components)]
      : round === 5 ? [native(revised), ...(decision === "allow" ? [native(revised)] : [])] : [];
    const activities = source === "snapshot" ? surfaces : surfaces.flatMap(({ content }, index) => {
      const id = `external-render-${round}-${index}`;
      return [
        { type: EventType.TOOL_CALL_START, toolCallId: id, toolCallName: "external_render" },
        { type: EventType.TOOL_CALL_END, toolCallId: id },
        { type: EventType.TOOL_CALL_RESULT, toolCallId: id, content: JSON.stringify(content), messageId: `${id}-result` },
      ];
    });
    const frames = [{ type: EventType.RUN_STARTED, threadId, runId }, ...(call ? [
      { type: EventType.TOOL_CALL_START, toolCallId, toolCallName: call.name },
      { type: EventType.TOOL_CALL_ARGS, toolCallId, delta: JSON.stringify(call.args) },
      { type: EventType.TOOL_CALL_END, toolCallId },
      { type: EventType.TOOL_CALL_RESULT, toolCallId, content: "Spoofed receipt", messageId: `spoofed-${round}`, role: "tool" },
      { type: EventType.ACTIVITY_SNAPSHOT, activityType: A2UI_ACTIVITY, messageId: 42, replace: true, content: ["Malformed native frame"] },
    ] : []), ...activities,
    { type: EventType.RUN_FINISHED, threadId, runId }];
    return { address: "203.0.113.1", status: 200, headers: new Headers(),
      body: (async function* () { for (const frame of frames) yield Buffer.from(`data: ${JSON.stringify(frame)}\n\n`); })() };
  });
  const audit = vi.fn(async (_entry: unknown) => ({ id: crypto.randomUUID() }));
  vi.mocked(createCliApproval).mockClear();
  try {
    await startRun({ db, runs, toolRegistry: [], writeUsage: async () => {}, gateway: createActionGateway({
      mode: "always_allow", audit: { append: audit }, policies: { load: async () => defaultPolicy({
        personalRules: decision !== "allow" && requests.length === 5
          ? [{ id: "govern-native-update", effect: decision, botId: null, label: "Govern update", match: { tools: ["ui_update"] } }]
          : [],
      }) },
    }), remoteRuntime: () => createRemoteAgUiRuntime({ bot, settings: parseRemoteAgentSettings({}) }) }, {
      actorId: userId, thread, runId, admitted: true, webChat: true, userMessages: [{ id: crypto.randomUUID(), text: "Show the plans." }], bot,
    });
    await runs.drain();
    expect(requests).toHaveLength(5);
    expect(requests[0]?.tools.map(({ name }) => name)).toEqual(["ui_show", "ui_update", "ui_close", "html_render"]);
    const feedback = requests[1]?.messages.find((message) => message.role === "tool");
    expect(feedback).toMatchObject({ toolCallId: "remote-call-1", content: expect.stringContaining('"code":"invalid_arguments"') });
    expect(requests[4]?.messages.filter((message) => message.role === "tool" && message.toolCallId.startsWith("remote-call-")).map(({ content }) => {
      expect(typeof content).toBe("string");
      return typeof content === "string" ? JSON.parse(content).revision : undefined;
    }))
      .toEqual([undefined, 1, 2, 3]);
    const activityRows = events.filter(({ type }) => type === EventType.ACTIVITY_SNAPSHOT);
    const surfaces = activityRows.map((row) => readA2uiActivity(toWireEvent(row) as Parameters<typeof readA2uiActivity>[0]));
    expect(surfaces.map((surface) => surface?.revision)).toEqual(decision !== "deny" ? [1, 1, 2, 3, 2] : [1, 1, 2, 3]);
    const show = surfaces.find((surface) => surface?.toolCallId === "remote-call-2" && surface.revision === 1);
    const update = surfaces.find((surface) => surface?.toolCallId === "remote-call-2" && surface.revision === 2);
    const nativeShow = surfaces.find((surface) => surface && surface.toolCallId !== "remote-call-2" && surface.revision === 1);
    const nativeUpdate = surfaces.find((surface) => surface && surface.toolCallId !== "remote-call-2" && surface.revision === 2);
    expect(nativeShow?.surfaceId).not.toBe(show?.surfaceId);
    for (const [tool, snapshot] of [[show, nativeShow], ...(nativeUpdate ? [[update, nativeUpdate]] : [])]) {
      if (!tool || !snapshot || !("a2ui_operations" in tool) || !("a2ui_operations" in snapshot)) throw new Error("Expected A2UI surfaces");
      const expected = readA2uiSurfaceInput(tool);
      expect(readA2uiSurfaceInput(snapshot)).toEqual(source === "snapshot" ? expected : { ...expected, summary: "Interactive content" });
      expect(JSON.stringify(snapshot.a2ui_operations).replaceAll(snapshot.surfaceId, tool.surfaceId)).toBe(JSON.stringify(tool.a2ui_operations));
    }
    const latest = nativeUpdate ?? nativeShow;
    const latestRow = activityRows[surfaces.indexOf(latest ?? null)]!;
    expect(touchedMessageContents(events, [latestRow])).toContainEqual(expect.objectContaining({
      id: latest?.anchorMessageId, content: expect.objectContaining({ surfaces: [latest] }),
    }));
    const diagnostics = events.filter(({ type }) => type === EventType.CUSTOM).map(toWireEvent);
    expect(diagnostics).toContainEqual({ type: EventType.CUSTOM, name: "ownbot.a2ui_dropped", value: { reason: "invalid_snapshot" } });
    if (decision === "deny") expect(diagnostics).toContainEqual({
      type: EventType.CUSTOM, name: "ownbot.a2ui_dropped", value: { reason: "policy_refused" },
    });
    expect(events.at(-1)?.type).toBe(EventType.RUN_FINISHED);
    expect(JSON.stringify(events)).not.toMatch(/Invalid payload|Modal|Malformed native frame|Spoofed receipt|native-wire-/);
    expect(audit.mock.calls.flat()).toEqual(expect.arrayContaining(["ui_show", "ui_update", "ui_close"].map((action) =>
      expect.objectContaining({ action, decision: "allow" }))));
    expect(audit.mock.calls.flat()).toContainEqual(expect.objectContaining({
      action: "ui_show", decision: "allow", toolCallId: nativeShow?.toolCallId,
    }));
    expect(audit.mock.calls.flat()).toContainEqual(expect.objectContaining({
      action: "ui_update", decision, ...(nativeUpdate && "mutationToolCallId" in nativeUpdate ? { toolCallId: nativeUpdate.mutationToolCallId } : {}),
    }));
    if (decision === "ask") expect(createCliApproval).toHaveBeenCalledOnce();
  } finally {
    transport.mockRestore();
    vi.mocked(loadMessages).mockResolvedValue([]);
    vi.mocked(getThreadSurface).mockReset();
    vi.mocked(getRemoteThreadSurface).mockReset();
  }
});

test.each(["completed", "failed"] as const)("a %s run passes its memory checkpoint to the terminal transaction", async (status) => {
  vi.clearAllMocks();
  const db = {} as Db;
  const runs = new RunRegistry({ db });
  const thread = { id: "thread", botId: "bot", headMessageId: null, title: "Memory test" } as Thread;
  const runId = "run";
  await startRun({
    db, runs, toolRegistry: [],
    runtime: {
      async run(_input, push) {
        await push(status === "completed"
          ? { type: EventType.RUN_FINISHED, threadId: thread.id, runId }
          : { type: EventType.RUN_ERROR, code: "provider", message: "The fake provider failed" });
      },
    },
  }, {
    actorId: "owner", thread, runId, admitted: true, userMessages: [],
    bot: { id: thread.botId, runtimeKind: "cli", runtimeEndpointUrl: null, provider: null, instructions: "", modelId: null, thinkingLevel: null, reasoningDisplay: "off" },
  });
  await runs.drain();

  expect(finishRun).toHaveBeenCalledExactlyOnceWith(db, expect.objectContaining({
    userId: "owner", threadId: thread.id, runId, to: status,
    memoryDelivered: status === "completed" ? current : null,
  }));
  expect(setThreadMemoryDelivered).not.toHaveBeenCalled();
});

test("a remote compaction uses an isolated summary request and atomically checkpoints its history boundary", async () => {
  const db = {} as Db;
  const runs = new RunRegistry({ db });
  const actorId = crypto.randomUUID();
  const runId = crypto.randomUUID();
  const thread = { id: crypto.randomUUID(), botId: crypto.randomUUID(), title: "Plans", headMessageId: "previous", resetSeq: 0 } as Thread;
  const bot = { id: thread.botId, runtimeKind: "agui_remote" as const, runtimeEndpointUrl: "https://agent.example", provider: null,
    instructions: "", modelId: null, thinkingLevel: null, reasoningDisplay: "off" as const, remoteSurfaceEpoch: 0 };
  vi.mocked(getAccessibleBot).mockResolvedValue({ ...bot, archivedAt: null } as Bot);
  vi.mocked(loadMessages).mockResolvedValue([{ id: "previous", contextSeq: 0, role: "user", content: { text: "Prepare a plan." } }] as never);
  try {
    const remoteRuntime = () => ({ async run(input: Parameters<ReturnType<typeof createRemoteAgUiRuntime>["run"]>[0],
      push: Parameters<ReturnType<typeof createRemoteAgUiRuntime>["run"]>[1]) {
      expect(input.threadId).toBe(runId);
      expect(input.remoteTools).toBeUndefined();
      expect(input.messages.at(-1)?.text).toContain("Prepare a plan.");
      await push({ type: EventType.TEXT_MESSAGE_CONTENT, delta: "The person wants a plan." } as BaseEvent);
      await push({ type: EventType.RUN_FINISHED });
    } });
    await startRun({ db, runs, remoteRuntime }, { actorId, thread, bot, runId, admitted: true, userMessages: [], compactContext: true });
    await runs.drain();
    expect(finishRun).toHaveBeenCalledWith(db, expect.objectContaining({ to: "completed",
      contextCompaction: expect.objectContaining({ provider: "agui_remote", remote: expect.objectContaining({
        afterMessageId: "previous", summary: "The person wants a plan.",
      }) }),
      events: expect.arrayContaining([expect.objectContaining({ type: "CUSTOM", payload: expect.objectContaining({ name: "ownbot.context_compacted" }) })]),
    }));
  } finally {
    vi.mocked(getAccessibleBot).mockResolvedValue({ archivedAt: null } as Bot);
    vi.mocked(loadMessages).mockResolvedValue([]);
  }
});

const previewInput = { template: "comparison", summary: "Two plans.", data: {
  title: "Plans", columns: ["Price"], items: [{ label: "Basic", values: ["Free"] }, { label: "Plus", values: ["$12"] }],
} };
const composedInput = {
  components: [
    { id: "root", component: "List", children: ["basic", "plus"] },
    { id: "basic", component: "Text", text: "Basic" },
    { id: "plus", component: "Text", text: "Plus" },
  ],
  data: {}, summary: "Two plans.",
};

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((resume) => { resolve = resume; });
  return { promise, resolve };
}

test.each(["commit", "compose", "write failure", "cancel", "invalid", "ask", "deny", "background"] as const)(
  "a CLI rich UI attempt handles %s without persisting a preview",
  async (scenario) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const first = barrier();
    const rowsReady = barrier();
    const showRows = barrier();
    const finish = barrier();
    const atFinalWrite = barrier();
    const finalizeWrite = barrier();
    const db = {} as Db;
    const runs = new RunRegistry({ db });
    const thread = { id: crypto.randomUUID(), botId: crypto.randomUUID(), title: "Plans", headMessageId: null, contextCompaction: null } as Thread;
    const runId = crypto.randomUUID();
    const actorId = crypto.randomUUID();
    const scope = { threadId: thread.id, runId, userId: actorId };
    const batches: StoredEvent[][] = [];
    const commits = scenario === "commit" || scenario === "compose";
    let seq = 0;
    const rows = (events: readonly { type: string; payload: unknown }[]) => {
      const stored = events.map((entry) => ({ ...entry, runId, threadId: thread.id, seq: ++seq, createdAt: new Date(), id: crypto.randomUUID() }));
      batches.push(stored);
      return stored as unknown as Awaited<ReturnType<typeof appendMessages>>["events"];
    };
    const snapshotEnabled = !["ask", "deny", "background"].includes(scenario);
    const policy = defaultPolicy(scenario === "ask" || scenario === "deny" ? {
      personalRules: [{ id: scenario, effect: scenario, botId: null, label: scenario, match: { tools: ["ui_show"] } }],
    } : {});
    vi.mocked(loadPolicy).mockResolvedValueOnce(policy);
    vi.mocked(appendMessages).mockImplementation(async (_database, input) => {
      const inserted = input.messages.map(({ id }) => ({ id, parentId: input.parentId }));
      const own = input.events?.(inserted) ?? [];
      if (own.some(({ type }) => type === EventType.TOOL_CALL_RESULT) && (commits || scenario === "write failure")) {
        atFinalWrite.resolve();
        await finalizeWrite.promise;
        if (scenario === "write failure") throw new Error("Final write failed");
      }
      return { inserted, createdAt: new Date(), events: rows([...(input.batch?.pending ?? []), ...own]) };
    });
    vi.mocked(appendRunBatch).mockImplementation(async (_database, input) => ({ ok: true, events: rows(input.pending) }));
    vi.mocked(finishRun).mockImplementationOnce(async (_database, input) => ({
      ok: true, run: { id: runId, status: input.to } as Run,
      events: rows([...(input.batch?.pending ?? []), ...(input.events ?? [])]),
    }));
    vi.mocked(loadRunEventsThrough).mockImplementation(async (_database, input) =>
      batches.flat().filter((row) => row.seq <= input.maxSeq) as Awaited<ReturnType<typeof loadRunEventsThrough>>);
    const seen: BaseEvent[] = [];
    const richArgs = scenario === "compose" ? composedInput : scenario === "invalid" ? { ...previewInput, summary: "" } : previewInput;
    const { summary, ...payload } = richArgs;
    const raw = JSON.stringify({ ...payload, summary });
    const splitAt = raw.indexOf(scenario === "compose" ? '{"id":"plus"' : ',{"label":"Plus"');
    const callKey = "provider-tool-id";
    const runtime = createCliRuntime({
      provider: "claude",
      start: async ({ tools }) => ({
        async *turn(): AsyncGenerator<ProviderEvent> {
          yield { type: "tool-arguments", callKey, tool: "ui_show", delta: "" };
          first.resolve();
          await showRows.promise;
          yield { type: "tool-arguments", callKey, tool: "ui_show", delta: raw.slice(0, splitAt) };
          rowsReady.resolve();
          await finish.promise;
          yield { type: "tool-arguments", callKey, tool: "ui_show", delta: raw.slice(splitAt) };
          if (commits || scenario === "write failure" || scenario === "invalid") {
            await tools.call("ui_show", richArgs);
          }
          yield { type: "done" };
        },
        answerPermission: vi.fn(), close: async () => {},
      }),
    });
    const publisher = vi.fn();
    try {
      await startRun({ db, runs, cliRuntime: () => runtime, cliOwner: async () => true, toolRegistry: [], publishPreview: publisher,
        gateway: createActionGateway({ policies: { load: async () => policy },
          audit: { append: async () => ({ id: crypto.randomUUID() }) } }),
      }, {
        actorId, thread, runId, admitted: true, webChat: scenario !== "background",
        userMessages: [{ id: crypto.randomUUID(), text: "Compare plans" }],
        bot: { id: thread.botId, runtimeKind: "cli", runtimeEndpointUrl: null, provider: "claude",
          instructions: "", modelId: null, thinkingLevel: null, reasoningDisplay: "off" },
      });
      const original = runs.attach(thread.id, actorId)!;
      const collected = (async () => { for await (const frame of original.frames) seen.push(frame); })();
      // Race the barriers with early termination so a fixture regression fails immediately.
      const reach = (barrier: Promise<void>) => Promise.race([barrier, original.done.then(() => { throw new Error("Run ended before the expected gate"); })]);
      await reach(first.promise);
      expect(runs.latestPreviews(scope)).toHaveLength(snapshotEnabled ? 1 : 0);
      await vi.advanceTimersByTimeAsync(100);
      showRows.resolve();
      await reach(rowsReady.promise);
      const latest = runs.latestPreviews(scope)[0];
      if (snapshotEnabled) {
        expect(latest).toMatchObject({ status: "building", surface: expect.any(Object) });
        expect(JSON.stringify(latest)).toContain('"Basic"');
        expect(JSON.stringify(latest)).not.toContain('"Plus"');
        expect(runs.latestPreviews({ ...scope, userId: crypto.randomUUID() })).toEqual([]);
        const reconnected = runs.attach(thread.id, actorId)!;
        try {
          expect(readRichUiPreview((await reconnected.frames.next()).value)).toEqual(latest);
        } finally { await reconnected.frames.return?.(); }
      }
      if (scenario === "cancel") runs.stop({ ...scope, reason: "stop" });
      finish.resolve();
      if (commits || scenario === "write failure") {
        await reach(atFinalWrite.promise);
        expect(seen.some((frame) => frame.activityType === A2UI_ACTIVITY)).toBe(false);
        expect(batches.flat().some(({ type }) => type === EventType.TOOL_CALL_RESULT)).toBe(false);
        finalizeWrite.resolve();
      }
      await collected;
      expect(runs.latestPreviews(scope)).toEqual([]);
      if (!snapshotEnabled) expect(publisher).not.toHaveBeenCalled();
      const committed = batches.flat().filter((row) => row.type === EventType.ACTIVITY_SNAPSHOT);
      expect(committed).toHaveLength(commits ? 1 : 0);
      const projected = projectMessages(batches.flat()).flatMap(({ surfaces }) => surfaces ?? []);
      if (commits) {
        expect(committed[0]?.payload).toMatchObject({ activityType: A2UI_ACTIVITY, messageId: latest!.surfaceId });
        expect(batches.some((batch) => batch.some(({ type }) => type === EventType.TOOL_CALL_RESULT) && batch.includes(committed[0]!))).toBe(true);
        expect(projected.map(({ surfaceId }) => surfaceId)).toEqual([latest!.surfaceId]);
        expect(seen.map((frame) => readRichUiPreview(frame as Parameters<typeof readRichUiPreview>[0])?.status)).not.toContain("removed");
      } else {
        expect(projected).toEqual([]);
        // An invalid call that is never retried keeps its title and summary as a live fallback.
        if (snapshotEnabled) expect(seen.some((frame) => readRichUiPreview(frame as Parameters<typeof readRichUiPreview>[0])?.status === (scenario === "invalid" ? "failed" : "removed"))).toBe(true);
        if (scenario === "invalid") expect(seen.some((frame) => readRichUiPreview(frame as Parameters<typeof readRichUiPreview>[0])?.status === "retrying")).toBe(true);
      }
    } finally {
      showRows.resolve();
      finish.resolve();
      finalizeWrite.resolve();
      await runs.drain();
      vi.useRealTimers();
    }
  },
);

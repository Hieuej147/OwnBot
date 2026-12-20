import { describe, expect, test, vi } from "vitest";
import { GuardedHttpError, guardedRequest } from "@ownbot/adapters";
import type { BaseEvent } from "@ag-ui/core";
import { A2UI_SCHEMA_CONTEXT_DESCRIPTION } from "@ag-ui/a2ui-middleware";
import { A2UI_CATALOG, a2uiCompositionCatalog, defaultPolicy, REFUSED_RUN_ERROR_MESSAGE, REMOTE_INTERRUPTED_RUN_ERROR_MESSAGE, REMOTE_MODEL_ERROR_MESSAGES, REMOTE_RUN_ERROR_MESSAGE, REMOTE_UNREACHABLE_RUN_ERROR_MESSAGE } from "@ownbot/contracts";
import type { Db, UsageRecordInput } from "@ownbot/db";
import { parseRemoteAgentSettings } from "../env.ts";
import { type AgentRuntime, type RunInput } from "./agent-runtime.ts";
import { createRemoteAgUiRuntime, remoteDial, remoteThreadId } from "./remote-runtime.ts";
import { createActionGateway } from "../gateway/gateway.ts";
import { RuntimeUnavailableError, runtimeFor } from "./runtime-registry.ts";
import { createRunUsageRecorder } from "./usage-recorder.ts";
import { RunRegistry } from "./run-registry.ts";
import { RunEventPipeline } from "./event-pipeline.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

vi.mock("@ownbot/adapters", async (importOriginal) => ({
  ...await importOriginal<typeof import("@ownbot/adapters")>(),
  guardedRequest: vi.fn(),
}));

describe("remote host tool continuation", () => {
  const origin = "https://agent.example";
  const runtime = createRemoteAgUiRuntime({
    bot: { id: "bot", runtimeKind: "agui_remote", runtimeEndpointUrl: origin },
    settings: parseRemoteAgentSettings({}),
  });
  const calls = ["first", "second"].flatMap((toolCallId) => [
    { type: "TOOL_CALL_START", toolCallName: "ui_show", toolCallId },
    { type: "TOOL_CALL_ARGS", toolCallId, delta: "{}" },
    { type: "TOOL_CALL_END", toolCallId },
  ]);
  const started = { type: "RUN_STARTED", threadId: "wire", runId: "wire" };
  const finished = { ...started, type: "RUN_FINISHED" };
  const error = { type: "RUN_ERROR", message: "Agent failed" };

  function scenario(first: object[], toolName = "ui_show", waitFor?: string, extra?: Partial<RunInput>, options?: {
    next: object[];
    maxToolRounds: number;
  }) {
    const receive = vi.mocked(guardedRequest);
    receive.mockReset();
    const sequence: string[] = [];
    const serve = (events: object[]): Awaited<ReturnType<typeof guardedRequest>> => ({
      status: 200, headers: new Headers(), address: "203.0.113.1", body: (async function* () {
        for (const event of events) {
          sequence.push(`receive:${(event as BaseEvent).type}`);
          yield new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`);
        }
        sequence.push("receive:eof");
      })(),
    });
    const fromRequest = (events: object[], body: string | undefined) => {
      if (!events.some((event) => "protocolVersion" in event)) return events;
      const { threadId, runId } = JSON.parse(body ?? "{}");
      return events.map((event) => "threadId" in event ? { ...event, threadId, runId } : event);
    };
    receive.mockImplementationOnce(async ({ body }) => serve(fromRequest(first, body)))
      .mockImplementationOnce(async () => serve(options?.next ?? [started, finished]));
    const calls: NonNullable<RunInput["remoteTools"]> = {
      tools: [{ name: toolName, description: "Test host tool", parameters: {} }],
      execute: vi.fn(async (id): Promise<true | "waiting"> => {
        sequence.push(`execute:${id}`);
        return id === waitFor ? "waiting" : true;
      }),
      messages: vi.fn(async () => ["first", "second"].map((id) => ({
        role: "tool" as const, id: `result-${id}`, toolCallId: id, text: "Result",
      }))),
    };
    const run = {
      threadId: "thread", runId: "run", messages: [], remoteTools: calls, recordRunUsage: async () => {},
      dial: { govern: async (_host, execute) => execute({} as never), redeem: () => {} },
      ...extra,
    } satisfies RunInput;
    const outbound: BaseEvent[] = [];
    const selectedRuntime = options ? createRemoteAgUiRuntime({
      bot: { id: "bot", runtimeKind: "agui_remote", runtimeEndpointUrl: origin },
      settings: { ...parseRemoteAgentSettings({}), maxToolRounds: options.maxToolRounds },
    }) : runtime;
    return { calls, receive, sequence, outbound, run: () => selectedRuntime.run(run, async (event) => { outbound.push(event); }) };
  }

  test.each([
    ["failure", [error]],
    ["truncation", []],
    ["failure after finish", [finished, error]],
  ])("never dispatches on %s", async (_label, tail) => {
    const exchange = scenario([started, ...calls, ...tail]);
    await exchange.run();
    expect(exchange.calls.execute).not.toHaveBeenCalled();
    expect(exchange.receive).toHaveBeenCalledTimes(1);
    expect(exchange.outbound.at(-1)?.type).toBe("RUN_ERROR");
  });

  test("dispatches in call order after a confirmed success and sends all results in a new POST", async () => {
    const exchange = scenario([started, ...calls, finished]);
    await exchange.run();
    expect(exchange.sequence.slice(7, 11)).toEqual(["receive:RUN_FINISHED", "receive:eof", "execute:first", "execute:second"]);
    const [start, next] = exchange.receive.mock.calls.map(([request]) => JSON.parse(request.body!));
    expect(start.threadId).toBe(next.threadId);
    expect(start.forwardedProps.ownbot).toEqual({ conversationId: start.threadId, purpose: "chat" });
    expect(next.forwardedProps.ownbot).toEqual(start.forwardedProps.ownbot);
    expect(start.runId).not.toBe(next.runId);
    expect(next.messages).toMatchObject([{ role: "tool", toolCallId: "first" }, { role: "tool", toolCallId: "second" }]);
    expect(exchange.outbound.at(-1)?.type).toBe("RUN_FINISHED");
  });

  test("sends an approved result once when the resumed run calls another tool", async () => {
    const approved = { role: "tool" as const, id: "result-first", toolCallId: "first", text: "Result" };
    const exchange = scenario([started, ...calls.filter(({ toolCallId }) => toolCallId === "second"), finished], "ui_show", undefined, { messages: [approved] });
    await exchange.run();
    const next = JSON.parse(exchange.receive.mock.calls[1]![0].body!);
    expect(next.messages.map(({ id }: { id: string }) => id)).toEqual(["result-first", "result-second"]);
  });

  test("enforces the configured host tool round limit before executing excess calls", async () => {
    const secondRound = calls.map((call) => ({ ...call, toolCallId: `next-${call.toolCallId}` }));
    const exchange = scenario([started, ...calls, finished], "ui_show", undefined, undefined, {
      maxToolRounds: 1, next: [started, ...secondRound, finished],
    });
    await exchange.run();
    expect(exchange.receive).toHaveBeenCalledTimes(2);
    expect(exchange.calls.execute).toHaveBeenCalledTimes(2);
    expect(exchange.outbound.at(-1)).toMatchObject({ type: "RUN_ERROR", code: "remote" });
  });

  test("offers streamed arguments to the host preview before the tool can execute", async () => {
    const previews: string[] = [];
    const execute = vi.fn(async (id: string) => { previews.push(`execute:${id}`); return true; });
    const exchange = scenario([started, ...calls, finished], "ui_show", undefined, { remoteTools: {
      tools: [{ name: "ui_show", description: "Show a UI", parameters: {} }], execute, messages: async () => [],
      preview(id: string, name: string, delta: string) { previews.push(`preview:${id}:${name}:${delta}`); },
    } });
    await exchange.run();
    expect(previews).toEqual(["preview:first:ui_show:{}", "preview:second:ui_show:{}", "execute:first", "execute:second"]);
  });

  test("stops at the host approval without opening a second POST", async () => {
    const exchange = scenario([started, ...calls.map((frame) =>
      frame.type === "TOOL_CALL_START" ? { ...frame, toolCallName: "tool_call" } : frame), finished], "tool_call", "second");
    await exchange.run();
    expect(exchange.calls.execute).toHaveBeenCalledTimes(2);
    expect(exchange.calls.messages).not.toHaveBeenCalled();
    expect(exchange.receive).toHaveBeenCalledTimes(1);
    expect(exchange.outbound.at(-1)?.type).toBe("RUN_FINISHED");
  });

  test("uses the 1.0 handoff order and declares its version on the next POST", async () => {
    const exchange = scenario([{ ...started, protocolVersion: "1.0" }, ...calls,
      { ...finished, outcome: { type: "success", pendingToolCallIds: ["second", "first"] } }]);
    await exchange.run();
    expect(vi.mocked(exchange.calls.execute).mock.calls.map(([id]) => id)).toEqual(["second", "first"]);
    const requests = exchange.receive.mock.calls.map(([request]) => JSON.parse(request.body ?? "{}"));
    expect(requests[0]).not.toHaveProperty("protocolVersion");
    expect(requests[1]).toMatchObject({ protocolVersion: "1.0", forwardedProps: { ownbot: requests[0].forwardedProps.ownbot } });
  });

  test("sends a trusted surface action in forwardedProps only on the first POST", async () => {
    const userAction = { name: "select", surfaceId: crypto.randomUUID(), sourceComponentId: "button",
      timestamp: "2026-12-05T11:00:00.000Z", context: { category: "Reading" } };
    const messages = [{ role: "user" as const, id: "message", text: '{"type":"a2ui_action","action":"select"}' }];
    const exchange = scenario([started, ...calls, finished], "ui_show", undefined, { surfaceAction: userAction, messages });
    await exchange.run();
    const [initial, next] = exchange.receive.mock.calls.map(([request]) => JSON.parse(request.body ?? "{}"));
    expect(initial).toMatchObject({ forwardedProps: { a2uiAction: { userAction } }, messages: [{ role: "user", content: messages[0]!.text }] });
    expect(next.forwardedProps).toEqual({ ownbot: { conversationId: initial.threadId, purpose: "chat" } });
  });

  test("declares the rendered catalog on the initial and continuation POSTs without adding tools", async () => {
    const exchange = scenario([started, ...calls, finished], "ui_show", undefined, { remoteA2ui: true });
    await exchange.run();
    expect(exchange.receive).toHaveBeenCalledTimes(2);
    for (const [{ body }] of exchange.receive.mock.calls) {
      const request = JSON.parse(body ?? "{}");
      expect(request.forwardedProps).toMatchObject({ a2uiClientCapabilities: { supportedCatalogIds: [A2UI_CATALOG] } });
      expect(request.tools.map(({ name }: { name: string }) => name)).toEqual(["ui_show"]);
      const catalog = JSON.parse(request.context.find(({ description }: { description: string }) =>
        description === A2UI_SCHEMA_CONTEXT_DESCRIPTION).value);
      expect(catalog.catalogId).toBe(A2UI_CATALOG);
      expect(Object.keys(catalog.components)).toEqual(Object.keys(a2uiCompositionCatalog));
      // Video takes exactly one source, url or artifactId, so neither is required by the schema itself.
      expect(catalog.components.Video.properties).toMatchObject({ url: expect.any(Object), artifactId: expect.any(Object) });
      expect(catalog.components.Video.required).not.toContain("url");
    }
  });

  test("sends the bot's host context like a CLI bot reads it, with secrets redacted", async () => {
    const extra = { remoteContext: { name: "Ledger", guidance: "Use metric units. Authorization: Bearer secret_example_12345", memory: "Prefers short answers", skills: "Pinned reference" } };
    const exchange = scenario([started, ...calls, finished], "ui_show", undefined, extra);
    await exchange.run();
    for (const [{ body }] of exchange.receive.mock.calls) {
      const { context } = JSON.parse(body ?? "{}");
      expect(context).toEqual(expect.arrayContaining([
        { description: "OwnBot bot name", value: "Ledger" },
        { description: "OwnBot host guidance", value: expect.stringContaining("Use metric units.") },
        { description: "OwnBot saved memories", value: "Prefers short answers" },
        { description: "OwnBot pinned skills", value: "Pinned reference" },
      ]));
      expect(JSON.stringify(context)).not.toMatch(/secret_example/);
    }
  });

  test("sends inline user attachments and text tool results on both wire profiles", async () => {
    const image = { type: "image" as const, source: { type: "data" as const, mimeType: "image/jpeg", value: "aGVsbG8=" } };
    const messages = [{ role: "user" as const, id: "message", text: "Inspect the picture", remoteAttachments: [image] }];
    for (const version of [undefined, "1.0"]) {
      const start = version ? { ...started, protocolVersion: version } : started;
      const exchange = scenario([start, ...calls, finished], "ui_show", undefined, { messages });
      await exchange.run();
      const [initial, next] = exchange.receive.mock.calls.map(([request]) => JSON.parse(request.body ?? "{}"));
      expect(initial.messages[0].content).toEqual([{ type: "text", text: "Inspect the picture" }, image]);
      const result = next.messages.find(({ toolCallId }: { toolCallId?: string }) => toolCallId === "first");
      expect(result.content).toBe("Result");
      expect(next.forwardedProps).toEqual({ ownbot: initial.forwardedProps.ownbot });
    }
  });

  test("takes an admitted steer at a successful POST boundary and keeps the same OwnBot run", async () => {
    const steer = { id: "steer", role: "user" as const, text: "Use the short version" };
    const takeSteers = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false);
    const exchange = scenario([started, finished], "ui_show", undefined, {
      takeRemoteSteers: takeSteers,
      remoteTools: { tools: [], execute: vi.fn(), messages: async () => [steer] },
    });
    await exchange.run();
    expect(exchange.receive).toHaveBeenCalledTimes(2);
    const [first, next] = exchange.receive.mock.calls.map(([request]) => JSON.parse(request.body ?? "{}"));
    expect(first.threadId).toBe(next.threadId);
    expect(first.runId).not.toBe(next.runId);
    expect(next.messages).toEqual([{ id: steer.id, role: "user", content: steer.text }]);
    expect(exchange.outbound).toEqual([expect.objectContaining({ type: "RUN_FINISHED", runId: "run" })]);
  });

  test.each([{ ids: ["unknown"] }, { ids: ["first", "first"] }])("refuses a 1.0 handoff with mismatched IDs ($ids)", async ({ ids }) => {
    const exchange = scenario([{ ...started, protocolVersion: "1.0" }, ...calls,
      { ...finished, outcome: { type: "success", pendingToolCallIds: ids } }]);
    await exchange.run();
    expect(exchange.calls.execute).not.toHaveBeenCalled();
    expect(exchange.outbound.at(-1)?.type).toBe("RUN_ERROR");
  });
});

describe("remote thread ID stability and isolation", () => {
  test("a stable UUID per (bot, thread) that does not contain either id", () => {
    const bot = crypto.randomUUID();
    const thread = crypto.randomUUID();
    const id = remoteThreadId(bot, thread);
    expect(id).toMatch(UUID);
    expect(remoteThreadId(bot, thread)).toBe(id);
    expect(id).not.toBe(thread);
    expect(remoteThreadId(crypto.randomUUID(), thread)).not.toBe(id);
    expect(remoteThreadId(bot, crypto.randomUUID())).not.toBe(id);
  });
});

test("a revoked remote run is refused inside the audited dial before any connection", async () => {
  const open = vi.fn(async () => "open");
  const append = vi.fn(async () => ({ id: crypto.randomUUID() }));
  const gateway = createActionGateway({ mode: "always_allow", policies: { load: async () => defaultPolicy() }, audit: { append } });
  const dial = remoteDial(gateway, { userId: "owner", botId: "bot", threadId: "thread", runId: "run", initiator: "person" }, async () => false);
  await expect(dial.govern("agent.example", open)).rejects.toThrow("dialling the remote agent was refused");
  expect(open).not.toHaveBeenCalled();
  expect(append).toHaveBeenCalledWith(expect.objectContaining({ action: "remote_agent" }));
});

describe("runtimeFor", () => {
  const cli = { async run() {} } satisfies AgentRuntime;
  const bot = { id: crypto.randomUUID(), runtimeEndpointUrl: null };

  test("picks the entry of the bot's kind", () => {
    expect(runtimeFor({ cli: () => cli, agui_remote: undefined }, { ...bot, runtimeKind: "cli" })).toBe(cli);
  });

  test.each(["agui_remote", "plugin", "__proto__", "toString"])("fails closed for kind %s without a runtime", (kind) => {
    expect(() => runtimeFor({ cli: () => cli, agui_remote: undefined }, { ...bot, runtimeKind: kind as never })).toThrow(
      RuntimeUnavailableError,
    );
  });
});

describe("createRunUsageRecorder", () => {
  const run = { userId: crypto.randomUUID(), botId: crypto.randomUUID(), threadId: crypto.randomUUID(), runId: crypto.randomUUID() };

  async function rows(usage: Parameters<ReturnType<typeof createRunUsageRecorder>>[0]): Promise<UsageRecordInput[]> {
    const written: UsageRecordInput[] = [];
    await createRunUsageRecorder({ run, write: async (row) => void written.push(row) })(usage);
    return written;
  }

  test("one 'run' row per reported entry, no cost", async () => {
    expect(
      await rows([
        { provider: "openai", model: "gpt-4o", inputTokens: 10, outputTokens: 3 },
        { model: "m2", inputTokens: 1 },
      ]),
    ).toEqual([
      { ...run, source: "run", provider: "openai", model: "gpt-4o", inputTokens: 10, outputTokens: 3, costUsd: null, usageMissing: false },
      { ...run, source: "run", provider: "remote", model: "m2", inputTokens: 1, outputTokens: null, costUsd: null, usageMissing: false },
    ]);
  });

  test("nothing reported: one usage_missing row", async () => {
    for (const usage of [null, []]) {
      expect(await rows(usage)).toEqual([
        { ...run, source: "run", provider: "remote", model: "unknown", inputTokens: null, outputTokens: null, costUsd: null, usageMissing: true },
      ]);
    }
  });

  test("labels lose control characters and are cut; counts that do not fit the ledger are dropped", async () => {
    const [row] = await rows([{ provider: "a\u0000b\nc", model: "x".repeat(500), inputTokens: 1.5, outputTokens: 3_000_000_000 }]);
    expect(row).toMatchObject({ provider: "abc", inputTokens: null, outputTokens: null, usageMissing: true });
    expect(row!.model).toHaveLength(200);
  });
});

describe("parseRemoteAgentSettings", () => {
  test("defaults disallow private origins and bound the remote transport", () => {
    expect(parseRemoteAgentSettings({})).toEqual({
      privateOrigins: new Set(),
      credentials: new Map(),
      connectTimeoutMs: 10_000,
      idleTimeoutMs: 120_000,
      maxEventBytes: 1024 * 1024,
      maxRunBytes: 16 * 1024 * 1024,
      maxToolRounds: 100,
      compactBytes: 400_000,
    });
  });

  test("tool rounds require a positive integer and automatic compaction can be disabled", () => {
    expect(parseRemoteAgentSettings({ REMOTE_AGENT_MAX_TOOL_ROUNDS: "5", REMOTE_AGENT_COMPACT_BYTES: "0" }))
      .toMatchObject({ maxToolRounds: 5, compactBytes: 0 });
    expect(() => parseRemoteAgentSettings({ REMOTE_AGENT_MAX_TOOL_ROUNDS: "0" })).toThrow(/REMOTE_AGENT_MAX_TOOL_ROUNDS/);
    expect(() => parseRemoteAgentSettings({ REMOTE_AGENT_COMPACT_BYTES: "-1" })).toThrow(/REMOTE_AGENT_COMPACT_BYTES/);
  });

  test("private origins are normalized and need no other list", () => {
    const settings = parseRemoteAgentSettings({ REMOTE_AGENT_PRIVATE_ORIGINS: "http://LOCALHOST:8123/" });
    expect([...settings.privateOrigins]).toEqual(["http://localhost:8123"]);
    expect(() => parseRemoteAgentSettings({ REMOTE_AGENT_PRIVATE_ORIGINS: "http://localhost:8123/path" })).toThrow(
      /REMOTE_AGENT_PRIVATE_ORIGINS/,
    );
  });

  test("credentials: one header per origin; errors never quote the value", () => {
    const origins = "https://agent.example.com";
    const settings = parseRemoteAgentSettings({
      REMOTE_AGENT_CREDENTIALS: JSON.stringify({ "https://Agent.example.com:443": { header: "Authorization", value: "Bearer s" } }),
    });
    expect(settings.credentials.get("https://agent.example.com")).toEqual({ header: "Authorization", value: "Bearer s" });

    const refused = [
      "not json",
      "[]",
      JSON.stringify({ "https://other.example.com/path": { header: "Authorization", value: "SECRET-1" } }),
      JSON.stringify({ [origins]: { header: "Host", value: "SECRET-1" } }),
      JSON.stringify({ [origins]: { header: "Content-Type", value: "SECRET-1" } }),
      JSON.stringify({ [origins]: { header: "bad header", value: "SECRET-1" } }),
      JSON.stringify({ [origins]: { header: "X-Key", value: "SECRET-1\r\nX-Injected: 1" } }),
      JSON.stringify({ [origins]: { header: "X-Key", value: "" } }),
      JSON.stringify({ [origins]: { header: "X-Key", value: "SECRET-1", extra: true } }),
    ];
    for (const raw of refused) {
      let message = "";
      try {
        parseRemoteAgentSettings({ REMOTE_AGENT_CREDENTIALS: raw });
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message, raw).toMatch(/REMOTE_AGENT_CREDENTIALS/);
      expect(message).not.toContain("SECRET-1");
    }
  });

  test("the run limit is at least the event limit", () => {
    expect(() => parseRemoteAgentSettings({ REMOTE_AGENT_MAX_EVENT_BYTES: "4096", REMOTE_AGENT_MAX_RUN_BYTES: "2048" })).toThrow(
      /REMOTE_AGENT_MAX_RUN_BYTES/,
    );
  });
});

test.each([
  { failure: "dns_failed", message: REMOTE_UNREACHABLE_RUN_ERROR_MESSAGE },
  { failure: "connect_failed", message: REMOTE_UNREACHABLE_RUN_ERROR_MESSAGE },
  { failure: "connect_timeout", message: REMOTE_UNREACHABLE_RUN_ERROR_MESSAGE },
  { failure: "address_not_allowed", message: REFUSED_RUN_ERROR_MESSAGE },
  { failure: "unexpected_response", message: REMOTE_RUN_ERROR_MESSAGE },
  { failure: "disconnected", message: REMOTE_INTERRUPTED_RUN_ERROR_MESSAGE },
  { failure: "idle_timeout", message: REMOTE_INTERRUPTED_RUN_ERROR_MESSAGE },
  { failure: "eof", message: REMOTE_INTERRUPTED_RUN_ERROR_MESSAGE },
  { failure: "invalid_event", message: REMOTE_RUN_ERROR_MESSAGE },
  { failure: "agent_error", message: REMOTE_RUN_ERROR_MESSAGE, remoteCode: undefined },
  { failure: "agent_error", message: REMOTE_RUN_ERROR_MESSAGE, remoteCode: "unknown_model_error" },
  { failure: "agent_error", message: REMOTE_RUN_ERROR_MESSAGE, remoteCode: "model_rate_limited " },
  { failure: "agent_error", message: REMOTE_RUN_ERROR_MESSAGE, remoteCode: "__proto__" },
  ...Object.entries(REMOTE_MODEL_ERROR_MESSAGES).map(([remoteCode, message]) => ({ failure: "agent_error" as const, remoteCode, message })),
] as const)("classifies remote failure $failure without another request", async (entry) => {
  const { failure, message } = entry;
  const transport = vi.mocked(guardedRequest).mockReset();
  if (failure === "dns_failed" || failure === "connect_failed" || failure === "connect_timeout" ||
    failure === "unexpected_response" || failure === "address_not_allowed") {
    transport.mockRejectedValueOnce(new GuardedHttpError(failure, failure === "unexpected_response" ? 503 : undefined));
  } else {
    transport.mockResolvedValueOnce({
      address: "203.0.113.1", status: 200, headers: new Headers(),
      body: (async function* () {
        yield Buffer.from('data: {"type":"RUN_STARTED","threadId":"wire","runId":"wire"}\n\n');
        if (failure === "disconnected" || failure === "idle_timeout") throw new GuardedHttpError(failure);
        if (failure === "invalid_event") yield Buffer.from("data: {invalid}\n\n");
        if (failure === "agent_error") yield Buffer.from(`data: ${JSON.stringify({
          type: "RUN_ERROR", code: entry.remoteCode,
          message: REMOTE_MODEL_ERROR_MESSAGES.model_rate_limited,
        })}\n\n`);
      })(),
    });
  }

  const runtime = createRemoteAgUiRuntime({
    bot: { id: "bot", runtimeKind: "agui_remote", runtimeEndpointUrl: "https://agent.example" },
    settings: parseRemoteAgentSettings({}),
  });
  const frames: BaseEvent[] = [];
  await runtime.run({
    threadId: "thread", runId: "run", messages: [], recordRunUsage: async () => {},
    dial: { govern: async (_host, execute) => execute({} as never), redeem: () => {} },
  }, async (frame) => { frames.push(frame); });
  expect(frames).toEqual([{ type: "RUN_ERROR", code: failure === "address_not_allowed" ? "refused" : "remote", message }]);
  expect(transport).toHaveBeenCalledTimes(1);
});

/** A promise the test settles when it chooses. */
function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

test("SSE comments keep the registry idle clock alive without extending its total limit", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const pending = Array.from({ length: 6 }, gate);
  const read = Array.from({ length: 7 }, gate);
  const encoder = new TextEncoder();
  const request = vi.mocked(guardedRequest).mockReset().mockImplementation(async ({ signal }) => ({
    status: 200, headers: new Headers(), address: "203.0.113.1",
    body: (async function* () {
      for (const [index, step] of pending.entries()) {
        read[index]!.resolve();
        await step.promise;
        signal.throwIfAborted();
        yield encoder.encode(": keepalive\n\n");
      }
      read[6]!.resolve();
      if (!signal.aborted) await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      signal.throwIfAborted();
    })(),
  }));
  const runtime = createRemoteAgUiRuntime({
    bot: { id: "bot", runtimeKind: "agui_remote", runtimeEndpointUrl: "https://agent.example" },
    settings: parseRemoteAgentSettings({}),
  });
  const runs = new RunRegistry({ db: {} as Db, maxDurationMs: 5_000, idleTimeoutMs: 1_000 });
  const pipeline = new RunEventPipeline({ config: { checkpointMs: 0, batchMaxBytes: 4096, batchMaxFrames: 8 },
    writeBatch: async () => ({ lastSeq: 0 }), onHalt: () => { throw new Error("Pipeline stopped"); } });
  let signal!: AbortSignal;
  const frames: BaseEvent[] = [];
  const done = runs.start({ threadId: "thread", runId: "run", userId: "user", play(runSignal) {
    signal = runSignal;
    return { pipeline, done: runtime.run({ threadId: "thread", runId: "run", messages: [], signal,
      onRemoteActivity: () => pipeline.noteActivity(), recordRunUsage: async () => {},
      dial: { govern: async (_host, execute) => execute({} as never), redeem() {} },
    }, async (frame) => { frames.push(frame); }) };
  } });
  try {
    for (const [index, step] of pending.entries()) {
      await read[index]!.promise;
      await vi.advanceTimersByTimeAsync(750);
      expect(signal.aborted).toBe(false);
      step.resolve();
    }
    await read[6]!.promise;
    expect(frames).toEqual([]);
    await vi.advanceTimersByTimeAsync(500);
    await done;
    expect(signal.reason).toBe("timeout");
    expect(request).toHaveBeenCalledTimes(1);
    expect(frames).toMatchObject([{ type: "RUN_ERROR", code: "cancelled" }]);
  } finally {
    for (const step of pending) step.resolve();
    runs.stop({ threadId: "thread", runId: "run", reason: "stop" });
    await done;
    vi.useRealTimers();
  }
});

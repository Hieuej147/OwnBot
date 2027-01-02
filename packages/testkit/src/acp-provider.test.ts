import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { CliSessionMissingError, SandboxRequestError, type ProviderEvent } from "@ownbot/adapter-kit";
import { defaultPolicy, PROVIDER_RUN_ERROR_MESSAGES } from "@ownbot/contracts";
import { cliPermissions } from "@ownbot/runner/executor/cli-permissions.ts";
import { createActionGateway } from "@ownbot/runner/gateway/gateway.ts";
import { providerFailureMessage } from "@ownbot/runner/executor/cli-runtime.ts";
import type { SandboxLifecycle } from "@ownbot/runner/sandbox/lifecycle.ts";
import { PROVIDER_SESSIONS, createProviderMcpBridge } from "@ownbot/adapters";
import { openMcpRelay } from "../../../apps/agent-computer/src/mcp-relay.ts";
import { fakeProviderCli, localLaunch, memoryProviderProcess, recordingTools } from "./provider-fakes.ts";
import { fakeAcp } from "./fixtures/provider-fakes/acp.mjs";

const acp = PROVIDER_SESSIONS.opencode!;

test("Grok restores the asking mode on a loaded ACP session", async () => {
  const messages: { method?: string; params?: unknown }[] = [];
  const signal = new AbortController().signal;
  const session = await PROVIDER_SESSIONS.grok!({
    launch: async () => memoryProviderProcess((send) => (message) => {
      messages.push(message);
      const result = message.method === "initialize"
        ? { protocolVersion: 1, agentCapabilities: { loadSession: true } }
        : message.method === "session/load"
          ? { modes: { currentModeId: "yolo", availableModes: [{ id: "default", name: "Default" }, { id: "yolo", name: "YOLO" }] } }
          : {};
      send({ jsonrpc: "2.0", id: message.id, result });
    }),
    tools: recordingTools(), sessionId: "saved-session", signal,
  });
  try {
    expect(messages).toContainEqual(expect.objectContaining({
      method: "session/set_mode", params: { sessionId: "saved-session", modeId: "default" },
    }));
  } finally {
    await session.close();
  }
});

test.each(["session/prompt", "session/load", "session/set_model"])("ACP preserves a sandbox error during %s", async (method) => {
  const failure = new SandboxRequestError("failed");
  const signal = new AbortController().signal;
  const options = {
    launch: async () => {
      let fail!: () => void;
      let stop!: () => void;
      const stopReading = new Promise<never>((_resolve, reject) => { fail = () => reject(failure); });
      const exited = new Promise<null>((resolve) => { stop = () => resolve(null); });
      const process = memoryProviderProcess((send) => (message) => {
        if (message.method === method) fail();
        else send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, sessionId: "saved-session" } });
      });
      return {
        ...process,
        stdout: (async function* () {
          const output = process.stdout[Symbol.asyncIterator]();
          for (;;) {
            const frame = await Promise.race([output.next(), stopReading]);
            if (frame.done) return;
            yield frame.value;
          }
        })(),
        exited,
        kill() { process.kill(); stop(); },
      };
    },
    tools: recordingTools(), noTools: true, signal,
  };
  if (method === "session/load") {
    await expect(acp({ ...options, sessionId: "saved-session" })).rejects.toBe(failure);
    return;
  }
  if (method === "session/set_model") {
    await expect(acp({ ...options, model: "other-model" })).rejects.toBe(failure);
    return;
  }
  const session = await acp(options);
  try {
    const turn = async () => { for await (const _event of session.turn({ text: "hello", signal })) { /* drained */ } };
    await expect(turn()).rejects.toBe(failure);
  } finally {
    await session.close();
  }
});
const logFile = () => join(mkdtempSync(join(tmpdir(), "ownbot-acp-")), "log.jsonl");
const entries = (file: string) => readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);

type FakeOptions = { authFailure?: string; hasSignInFile?: boolean; alwaysFail?: boolean; launches?: number[]; provider?: "antigravity" };

function fakeLaunch(log: Array<Record<string, unknown>>, options: FakeOptions = {}) {
  let launches = 0;
  return async (args: string[]) => {
    options.launches?.push(launches + 1);
    const failure = ++launches === 1 || options.alwaysFail ? options.authFailure : undefined;
    const process = memoryProviderProcess((send) => fakeAcp(
      (message: object) => send({ jsonrpc: "2.0", ...message }), (entry: Record<string, unknown>) => log.push(entry), args, failure, options.hasSignInFile,
    ));
    return { ...process, hasSignInFile: Promise.resolve(options.hasSignInFile === true) };
  };
}

async function runFakeTurn(text: string, decide: boolean | ((request: Extract<ProviderEvent, { type: "permission" }>["request"]) => Promise<boolean>), options: FakeOptions = {}) {
  const log: Array<Record<string, unknown>> = [];
  const provider = options.provider ? PROVIDER_SESSIONS[options.provider]! : acp;
  const session = await provider({ launch: fakeLaunch(log, options), tools: recordingTools(), noTools: true, signal: new AbortController().signal });
  const events: ProviderEvent[] = [];
  try {
    for await (const event of session.turn({ text, signal: new AbortController().signal })) {
      events.push(event);
      if (event.type === "permission") await session.answerPermission(event.request.requestId, typeof decide === "boolean" ? decide : await decide(event.request));
    }
  } finally {
    await session.close();
  }
  return { events, log };
}

test("ACP cancels when the agent offers only a persistent grant", async () => {
  const { events, log } = await runFakeTurn("persistent approval only", true);
  expect(events.some(({ type }) => type === "permission")).toBe(false);
  expect(log).toContainEqual({ permission: { outcome: "cancelled" }, tool: null });
});

test.each(["answered", "skipped"] as const)("ACP returns the wire result when the user has %s a form", async (status) => {
  const log: Record<string, unknown>[] = [];
  const signal = new AbortController().signal;
  const session = await acp({ launch: fakeLaunch(log), tools: recordingTools(), signal });
  const questions = [];
  try {
    for await (const event of session.turn({ text: "choose target", signal })) {
      if (event.type !== "question") continue;
      questions.push(...event.questions);
      event.respond(status === "answered"
        ? { status, answers: [{ questionId: "q1", question: "Target", answer: "Staging" }] }
        : { status });
    }
  } finally {
    await session.close();
  }
  expect(questions).toEqual([expect.objectContaining({
    id: "q1", question: "Target", options: [{ label: "Preview" }, { label: "Staging" }],
  })]);
  expect(log).toContainEqual({ elicitation: status === "answered"
    ? { action: "accept", content: { target: "staging" } }
    : { action: "decline" } });
});

test("ACP finishes with streamed text when OpenCode cancels after a permission denial", async () => {
  const { events, log } = await runFakeTurn("cancel on rejection", false);
  expect(log).toContainEqual({ permission: { outcome: "selected", optionId: "no" }, tool: null });
  expect(events.filter(({ type }) => type === "text")).toEqual([
    { type: "text", delta: "You said cancel on rejection. " },
  ]);
  expect(events.at(-1)).toEqual({ type: "done" });
});

test.each([
  ["fetch approval", true, "fetch_url", { url: "https://example.com" }],
  ["web search approval", true, "web_search", { query: "weather" }],
  ["structured approval", false, "run_agent_tool", { kind: "execute", title: "Run structured command", rawInput: { command: { program: "printf", args: ["ok"] } } }],
  ["native command named like MCP", false, "Bash", { command: "printf ok" }],
] as const)("ACP forwards %s to governance", async (text, allowed, tool, input) => {
  const { events, log } = await runFakeTurn(text, allowed);
  const requests = events.flatMap((event) => event.type === "permission" ? [event.request] : []);
  expect(requests).toEqual([expect.objectContaining({ tool, input })]);
  expect(log).toContainEqual({ permission: { outcome: "selected", optionId: allowed ? "yes" : "no" }, tool: null });
});

test("Antigravity preserves an MCP load error from session/load", async () => {
  await expect(PROVIDER_SESSIONS.antigravity!({
    launch: async () => memoryProviderProcess((send) => (message) => {
      if (message.method === "initialize") {
        send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
      } else if (message.method === "session/load") {
        send({ jsonrpc: "2.0", id: message.id, error: {
          code: -32603, message: "Internal error", data: { details: "MCP load failed for ownbot: 401 Unauthorized" },
        } });
      }
    }),
    tools: recordingTools(), sessionId: "saved-session", signal: new AbortController().signal,
  })).rejects.toThrow(PROVIDER_RUN_ERROR_MESSAGES.mcpLoad);
});

test("ACP follows in-progress and terminal updates and skips requested and bridged calls", async () => {
  const { events } = await runFakeTurn("native activity", true);
  expect(events.filter((event) => event.type === "activity")).toMatchObject([
    { id: "read", tool: "read", phase: "started", input: { title: "Read notes", rawInput: { path: "/workspace/notes.md" } } },
    { id: "read", phase: "completed", output: [{ type: "content", content: { type: "text", text: "notes" } }] },
  ]);
  expect(events.filter((event) => event.type === "permission")).toHaveLength(1);
});

test.each(["gemini command", "argv command"])("ACP governs %s as Bash", async (scenario) => {
  const { events } = await runFakeTurn(scenario, false);
  expect(events.filter((event) => event.type === "permission")).toEqual([
    { type: "permission", request: expect.objectContaining({ tool: "Bash", input: { command: "ls -la" } }) },
  ]);
});

test.each([
  ["read permission", "read_file", false],
  ["read permission", "read_file", true],
  ["search permission", "list_files", false],
  ["search permission", "list_files", true],
] as const)("ACP %s uses %s under default policy and deny rules (deny: %s)", async (scenario, tool, deny) => {
  const policy = defaultPolicy({ personalRules: deny ? [{ id: "deny", label: "Deny reads", botId: null, effect: "deny", match: { tools: [tool] } }] : [] });
  const append = vi.fn(async (_row: import("@ownbot/adapter-kit").AuditRecord) => ({ id: "audit" }));
  const gateway = createActionGateway({ policies: { load: async () => policy }, audit: { append }, mode: "always_allow" });
  const scope = { userId: "user", botId: "bot", threadId: "thread", runId: "run", initiator: "person" as const };
  // The computer confirms the path stays in the workspace (its openat2 guard), so only policy decides.
  const lifecycle = { verifyNativePath: async () => {} } as unknown as SandboxLifecycle;
  const access = cliPermissions({ provider: "opencode", db: undefined!, scope, lease: undefined, gateway, push: async () => {},
    signal: new AbortController().signal, sandbox: { lifecycle, provider: "opencode" } });
  const { log } = await runFakeTurn(scenario, async (request) => access.permission(request).then(({ allowed }) => allowed, () => false));
  expect(append.mock.calls.map(([row]) => [row.action, row.decision])).toEqual([[tool, deny ? "deny" : "allow"]]);
  expect(log).toContainEqual({ permission: { outcome: "selected", optionId: deny ? "no" : "yes" }, tool: null });
});

test.each(["session/new", "session/prompt"])("Antigravity retries %s once on authentication required with a sign-in file", async (authFailure) => {
  const launches: number[] = [];
  const { events, log } = await runFakeTurn("hello", true, { provider: "antigravity", authFailure, hasSignInFile: true, launches });
  expect(launches).toEqual([1, 2]);
  expect(log.filter((entry) => "authenticate" in entry)).toEqual([]);
  expect(events.filter(({ type }) => type === "session")).toHaveLength(1);
  expect(events.at(-1)).toEqual({ type: "done" });
});

test.each([false, true])("ACP surfaces persistent authentication failure (sign-in file: %s)", async (hasSignInFile) => {
  const launches: number[] = [];
  await expect(runFakeTurn("hello", true, { authFailure: "session/new", hasSignInFile, alwaysFail: true, launches }))
    .rejects.toMatchObject({ code: -32000 });
  expect(launches).toEqual(hasSignInFile ? [1, 2] : [1]);
});

async function relayed() {
  const tools = recordingTools();
  const bridge = await createProviderMcpBridge({ signal: new AbortController().signal, tools: tools.list.map((tool) => ({ ...tool, inputSchema: { ...tool.inputSchema, type: "object" as const } })), call: tools.call });
  return {
    tools,
    relay: { open: openMcpRelay, handler: (request: Request) => {
      request.headers.set("authorization", `Bearer ${bridge.token}`);
      return bridge.request(request);
    } },
  };
}

test.each(["session/new", "session/load"])("ACP sends OwnBot MCP on %s without an advertised HTTP capability", async (method) => {
  const requests: unknown[] = [];
  const relay = { url: "http://127.0.0.1:8765/mcp", token: "test-token" };
  const session = await acp({
    launch: async () => ({
      ...memoryProviderProcess((send) => (message) => {
        if (message.method === method) requests.push(message.params);
        const result = message.method === "initialize"
          ? { protocolVersion: 1, agentCapabilities: { loadSession: true } }
          : { sessionId: "saved-session" };
        send({ jsonrpc: "2.0", id: message.id, result });
      }),
      relay,
    }),
    tools: recordingTools(),
    sessionId: method === "session/load" ? "saved-session" : undefined,
    signal: new AbortController().signal,
  });
  await session.close();
  expect(requests).toEqual([expect.objectContaining({
    mcpServers: [{ type: "http", name: "ownbot", url: `${relay.url}/ownbot`, headers: [{ name: "Authorization", value: "Bearer test-token" }] }],
  })]);
});

test("Grok gets two valid HTTP MCP server names and recognizes browser bridge activity", async () => {
  const tools = recordingTools();
  tools.list = [...tools.list, { ...tools.list[0]!, name: "browser_snapshot" }];
  const relay = { url: "http://127.0.0.1:8765/mcp", token: "test-token" };
  let servers: { name: string; type: string; url: string }[] = [];
  const signal = new AbortController().signal;
  const session = await PROVIDER_SESSIONS.grok!({
    launch: async () => ({
      ...memoryProviderProcess((send) => (message) => {
        const respond = (result: object) => send({ jsonrpc: "2.0", id: message.id, result });
        if (message.method === "initialize") respond({ protocolVersion: 1 });
        if (message.method === "session/new") {
          servers = (message.params as { mcpServers: typeof servers }).mcpServers;
          respond({ sessionId: "session" });
        }
        if (message.method === "session/prompt") {
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "session", update: {
            sessionUpdate: "tool_call", toolCallId: "browser", title: "ownbot_browser__browser_snapshot", status: "in_progress",
          } } });
          respond({ stopReason: "end_turn" });
        }
      }),
      relay,
    }), tools, signal,
  });
  const events: ProviderEvent[] = [];
  try {
    for await (const event of session.turn({ text: "inspect MCP namespaces", signal })) events.push(event);
  } finally {
    await session.close();
  }
  expect(servers).toMatchObject([
    { type: "http", name: "ownbot", url: `${relay.url}/ownbot` },
    { type: "http", name: "ownbot_browser", url: `${relay.url}/ownbot_browser` },
  ]);
  expect(servers.every(({ name }) => /^[A-Za-z_](?:[A-Za-z0-9]|_(?!_))*[A-Za-z0-9]$/.test(name))).toBe(true);
  expect(events.map(({ type }) => type)).toEqual(["session", "done"]);
});

test.each([
  "⚠ The MCP server 'ownbot_browser' failed to initialize: connection refused. Fix the MCP server.",
  "Agent execution error: MCP load failed for ownbot: connection refused",
])("Antigravity fails the turn on an MCP startup diagnostic", async (diagnostic) => {
  const signal = new AbortController().signal;
  const session = await PROVIDER_SESSIONS.antigravity!({
    launch: async () => memoryProviderProcess((send) => (message) => {
      const respond = (result: object) => send({ jsonrpc: "2.0", id: message.id, result });
      if (message.method === "initialize") respond({ protocolVersion: 1 });
      if (message.method === "session/new") respond({ sessionId: "session" });
      if (message.method === "session/prompt") {
        send({ jsonrpc: "2.0", method: "session/update", params: {
          sessionId: "session", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: diagnostic } },
        } });
        respond({ stopReason: "end_turn" });
      }
    }),
    tools: recordingTools(), signal,
  });
  const events: ProviderEvent[] = [];
  const turn = async () => {
    for await (const event of session.turn({ signal, text: "hello" })) events.push(event);
  };
  try {
    await expect(turn()).rejects.toThrow(PROVIDER_RUN_ERROR_MESSAGES.mcpLoad);
    expect(events).toEqual([]);
  } finally {
    await session.close();
  }
});

async function runWarningTurn(chunks: string[], events: ProviderEvent[], provider = PROVIDER_SESSIONS.antigravity!) {
  const signal = new AbortController().signal;
  const session = await provider({
    launch: async () => memoryProviderProcess((send) => (message) => {
      const respond = (result: object) => send({ jsonrpc: "2.0", id: message.id, result });
      if (message.method === "initialize") respond({ protocolVersion: 1 });
      if (message.method === "session/new") respond({ sessionId: "session" });
      if (message.method === "session/prompt") {
        for (const text of chunks) {
          send({ jsonrpc: "2.0", method: "session/update", params: {
            sessionId: "session", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
          } });
        }
        respond({ stopReason: "end_turn" });
      }
    }),
    tools: recordingTools(), signal,
  });
  try {
    for await (const event of session.turn({ signal, text: "hello" })) events.push(event);
  } finally {
    await session.close();
  }
}

const marker = "\n\u26a0 ";
const retryNotice = (attempt: number, detail: string) => `${marker}API error (attempt ${attempt}): ${detail}`;
const interrupted = retryNotice(1, "503 from the test observatory");
const repeating = retryNotice(2, "the sample request is queued again");
const transcript = (events: ProviderEvent[]) => events.flatMap((event) => event.type === "text" ? [event.delta] : []).join("");

test.each([
  ["shared line break", [interrupted.slice(0, 2), interrupted.slice(2, 14), interrupted.slice(14), repeating, "\n"]],
  ["separate line breaks", [interrupted, "\n", repeating + "\n"]],
  ["oversized retry notice", [retryNotice(1, "calibration ".repeat(750)), "\n"]],
] as const)("ACP resumes streaming after %s", async (_scenario, chunks) => {
  const events: ProviderEvent[] = [];
  const text = "Readings match.\n\u26a0 Inspect the next sample.";
  await runWarningTurn([...chunks, text.slice(0, 9), text.slice(9)], events);
  expect(transcript(events)).toBe(text);
  expect(events.at(-1)).toEqual({ type: "done" });
});

test.each([
  ["unfinished retry", [interrupted], "unavailable"],
  ["retry ending with a line break", [interrupted, "\n"], "unavailable"],
  ["different final retry", [interrupted, repeating + " after a 429 response", "\n"], "rateLimit"],
  ["quota failure after retry", [interrupted, marker + "Sample account quota reached."], "limit"],
  ["terminal failure", [marker + "The instrument stopped accepting samples."], "other"],
  ["oversized terminal notice", [marker + "calibration ".repeat(750), "test account ran out of credits"], "limit"],
] as const)("ACP fails without streaming the %s", async (_scenario, chunks, kind) => {
  const events: ProviderEvent[] = [];
  const result = runWarningTurn([...chunks], events);
  await expect(result).rejects.toSatisfy((error: unknown) =>
    error instanceof Error && providerFailureMessage(error.message) === PROVIDER_RUN_ERROR_MESSAGES[kind]
      && !error.message.includes("calibration") && error.message.length < 256,
  );
  expect(events.some(({ type }) => type === "text" || type === "done")).toBe(false);
});

test("a generic ACP agent streams diagnostic-shaped prose as supplied", async () => {
  const events: ProviderEvent[] = [];
  const answer = `${interrupted}\nThe second reading is ready.`;
  await runWarningTurn([answer], events, acp);
  expect(transcript(events)).toBe(answer);
  expect(events.at(-1)).toEqual({ type: "done" });
});

test.each([
  { name: "at the start of a turn", chunks: ["\n", "\u26a0", "\ufe0f Recheck the dial."], answer: "\n\u26a0\ufe0f Recheck the dial." },
  { name: "after a retry warning", chunks: [`${interrupted}\n\u26a0`, "\ufe0f", " Recheck the dial."], answer: "\u26a0\ufe0f Recheck the dial." },
])("ACP preserves the authored warning emoji $name", async ({ chunks, answer }) => {
  const events: ProviderEvent[] = [];
  await runWarningTurn(chunks, events);
  expect(transcript(events)).toBe(answer);
  expect(events.at(-1)).toEqual({ type: "done" });
});

test.each([
  { inputTokens: 6, cachedReadTokens: 20, cachedWriteTokens: 4, totalTokens: 33 },
  { inputTokens: 30, cachedReadTokens: 20, cachedWriteTokens: 4, totalTokens: 33 },
  { inputTokens: 6, cachedReadTokens: 20, cachedWriteTokens: 4, thoughtTokens: 2, totalTokens: 35 },
  { inputTokens: 30, cachedReadTokens: 20, cachedWriteTokens: 4, thoughtTokens: 2, totalTokens: 35 },
])("ACP counts cache tokens once with a reported input of $inputTokens and total of $totalTokens", async (usage) => {
  const signal = new AbortController().signal;
  const session = await acp({
    launch: async () => memoryProviderProcess((send) => (message) => {
      const respond = (result: object) => send({ jsonrpc: "2.0", id: message.id, result });
      if (message.method === "initialize") respond({ protocolVersion: 1 });
      if (message.method === "session/new") respond({ sessionId: "session" });
      if (message.method === "session/prompt") respond({ stopReason: "end_turn", usage: { ...usage, outputTokens: 3 } });
    }),
    tools: recordingTools(), noTools: true, signal,
  });
  const events: ProviderEvent[] = [];
  try {
    for await (const event of session.turn({ signal, text: "hello" })) events.push(event);
  } finally {
    await session.close();
  }
  expect(events).toContainEqual({ type: "usage", usage: { model: "acp", inputTokens: 30, outputTokens: 3, costUsd: null } });
});

test("ACP counts only the increase in reported cumulative USD cost", async () => {
  const signal = new AbortController().signal;
  let total = 0;
  const session = await acp({
    launch: async () => memoryProviderProcess((send) => (message) => {
      const respond = (result: object) => send({ jsonrpc: "2.0", id: message.id, result });
      if (message.method === "initialize") respond({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
      const report = (amount: number) => send({ jsonrpc: "2.0", method: "session/update", params: {
        sessionId: "session", update: { sessionUpdate: "usage_update", used: 9, size: 100, cost: { amount, currency: "USD" } },
      } });
      if (message.method === "session/load") {
        total = 0.5;
        report(total);
        respond({});
      }
      if (message.method === "session/prompt") {
        total += 0.125;
        report(total);
        respond({ stopReason: "end_turn" });
      }
    }),
    tools: recordingTools(), noTools: true, sessionId: "session", signal,
  });
  const costs: Array<number | null> = [];
  try {
    for (const text of ["one", "two"]) {
      for await (const event of session.turn({ signal, text })) {
        if (event.type === "usage") costs.push(event.usage.costUsd);
      }
    }
  } finally {
    await session.close();
  }
  expect(costs).toEqual([0.125, 0.125]);
});

test.each([true, false])("an ACP turn asks for the command (allowed: %s) and reaches OwnBot's tools through the computer's relay", async (allowed) => {
  const log = logFile();
  const { tools, relay } = await relayed();
  const session = await acp({ launch: localLaunch(fakeProviderCli("acp"), log, relay), tools, instructions: "Be brief.", signal: new AbortController().signal });
  const events: ProviderEvent[] = [];
  for await (const event of session.turn({ text: "hello", signal: new AbortController().signal })) {
    events.push(event);
    if (event.type === "permission") await session.answerPermission(event.request.requestId, allowed);
  }
  await session.close();

  expect(events[0]).toEqual({ type: "session", sessionId: expect.stringMatching(/^fake-acp-session-/) });
  expect(events.filter(({ type }) => type === "context_usage")).toEqual([{ type: "context_usage", usedTokens: 85, contextWindow: 100 }]);
  expect(events).toContainEqual({ type: "reasoning", delta: "considering" });
  expect(events.flatMap((event) => event.type === "permission" ? [[event.request.tool, event.request.input]] : [])).toEqual([["Bash", { command: "printf ok" }]]);
  // The instructions ride on the first prompt of a new session.
  expect(events.flatMap((event) => event.type === "text" ? [event.delta] : []).join("")).toBe(`You said Be brief.\n\nhello. ${allowed ? "Ran it." : "Skipped it."}`);
  expect(events.slice(-2)).toEqual([{ type: "usage", usage: { model: "acp", inputTokens: 6, outputTokens: 3, costUsd: null } }, { type: "done" }]);
  expect(tools.calls).toEqual([["get_current_time", {}]]);

  const logged = entries(log);
  expect((logged[0] as { argv: string[] }).argv).toEqual(["acp"]);
  expect(logged).toContainEqual({ "session/new": { sessionId: null, cwd: "/workspace", mcp: true } });
  expect(logged.find((entry) => "permission" in entry)).toMatchObject({
    permission: { outcome: "selected", optionId: allowed ? "yes" : "no" },
    tool: { status: 200, result: { content: [{ type: "text", text: "12:00" }], isError: false } },
  });
});

test("an ACP session is loaded by its saved id, and one the agent no longer has is reported", async () => {
  const log = logFile();
  const { tools, relay } = await relayed();
  const launch = localLaunch(fakeProviderCli("acp"), log, relay);
  const loaded = await acp({
    launch, tools, sessionId: "fake-acp-session", signal: new AbortController().signal,
    instructions: "Original bot instructions.", toolInstructions: "Find catalog tools with tool_search.",
  });
  const events: ProviderEvent[] = [];
  for await (const event of loaded.turn({ text: "again", signal: new AbortController().signal })) {
    events.push(event);
    if (event.type === "permission") await loaded.answerPermission(event.request.requestId, true);
  }
  await loaded.close();
  expect(events.flatMap((event) => event.type === "text" ? [event.delta] : []).join("")).toBe("You said Find catalog tools with tool_search.\n\nagain. Ran it.");
  await expect(acp({ launch, tools, sessionId: "missing-session", signal: new AbortController().signal })).rejects.toBeInstanceOf(CliSessionMissingError);
  expect(entries(log).filter((entry) => "session/load" in entry)).toEqual([
    { "session/load": { sessionId: "fake-acp-session", cwd: "/workspace", mcp: true } },
    { "session/load": { sessionId: "missing-session", cwd: "/workspace", mcp: true } },
  ]);
});

test("a loaded ACP session whose history the agent lost fails its first prompt as a missing session", async () => {
  const log = logFile();
  const { tools, relay } = await relayed();
  const launch = localLaunch(fakeProviderCli("acp"), log, relay);
  const loaded = await acp({ launch, tools, sessionId: "forgotten-session", signal: new AbortController().signal });
  const turn = async () => { for await (const _event of loaded.turn({ text: "again", signal: new AbortController().signal })) { /* drained */ } };
  // The runner starts a new session for this error, before anything of the turn was shown.
  await expect(turn()).rejects.toBeInstanceOf(CliSessionMissingError);
  await loaded.close();
});

test("Antigravity, which needs sign-in, is signed in once with its key method", async () => {
  const log = logFile();
  const { tools, relay } = await relayed();
  const session = await PROVIDER_SESSIONS.antigravity!({ launch: localLaunch(fakeProviderCli("acp"), log, relay), tools, signal: new AbortController().signal });
  await session.close();
  const logged = entries(log);
  expect((logged[0] as { argv: string[] }).argv).toEqual(["acp", "--gemini-dir=/opt/ownbot/provider-home", "--app-data-dir=antigravity-acp", "--disable-telemetry"]);
  expect(logged.filter((entry) => "authenticate" in entry)).toEqual([{ authenticate: "gemini-api-key" }]);
  expect(logged).toContainEqual({ "session/new": { sessionId: null, cwd: "/workspace", mcp: true } });
});

test.each([undefined, "fake-acp-session"])("ACP applies model and effort before prompting with saved session %s", async (sessionId) => {
  const log: Array<Record<string, unknown>> = [];
  const launch = fakeLaunch(log);
  const session = await acp({ launch, tools: recordingTools(), sessionId, model: "large", thinkingLevel: "xhigh", noTools: true, signal: new AbortController().signal });
  try {
    for await (const event of session.turn({ text: "hello", signal: new AbortController().signal })) {
      if (event.type === "permission") await session.answerPermission(event.request.requestId, false);
    }
  } finally {
    await session.close();
  }
  expect(log.filter((entry) => "config" in entry || "prompt" in entry)).toEqual([
    { config: { sessionId: session.sessionId, configId: "model", value: "large" } },
    { config: { sessionId: session.sessionId, configId: "effort", value: "extra-high" } },
    { prompt: session.sessionId },
  ]);
});

test("a model the agent no longer offers fails as the provider's model error, not a generic failure", async () => {
  const log: Array<Record<string, unknown>> = [];
  const opened = acp({ launch: fakeLaunch(log), tools: recordingTools(), model: "gone", noTools: true, signal: new AbortController().signal });
  const error = await opened.then(async (session) => { await session.close(); return undefined; }, (failure: unknown) => failure);
  expect(error).toBeInstanceOf(Error);
  expect(providerFailureMessage((error as Error).message)).toBe(PROVIDER_RUN_ERROR_MESSAGES.model);
  expect(log.filter((entry) => "config" in entry || "model" in entry)).toEqual([]);
});

test("ACP leaves an effort the agent does not offer to its default and still prompts", async () => {
  const log: Array<Record<string, unknown>> = [];
  const session = await acp({ launch: fakeLaunch(log), tools: recordingTools(), thinkingLevel: "minimal", noTools: true, signal: new AbortController().signal });
  try {
    for await (const event of session.turn({ text: "hello", signal: new AbortController().signal })) {
      if (event.type === "permission") await session.answerPermission(event.request.requestId, false);
    }
  } finally {
    await session.close();
  }
  expect(log.filter((entry) => "config" in entry || "prompt" in entry)).toEqual([{ prompt: session.sessionId }]);
});

test("ACP uses session/set_model and the advertised effort spelling for legacy model metadata", async () => {
  const log: Array<Record<string, unknown>> = [];
  const session = await PROVIDER_SESSIONS.antigravity!({
    launch: fakeLaunch(log), tools: recordingTools(),
    model: "large", thinkingLevel: "none", noTools: true, signal: new AbortController().signal,
  });
  await session.close();
  expect(log.filter((entry) => "model" in entry)).toEqual([
    { model: { sessionId: session.sessionId, modelId: "large" } },
    { model: { sessionId: session.sessionId, modelId: "large", _meta: { reasoningEffort: "off" } } },
  ]);
});

test("ACP plan updates become whole plans", async () => {
  const { events } = await runFakeTurn("plan", true);
  expect(events.flatMap((event) => event.type === "plan" ? [event.plan] : [])).toEqual([
    { steps: [{ title: "Đọc ghi chú", status: "in_progress" }, { title: "Tóm tắt", status: "pending" }] },
    { steps: [{ title: "Đọc ghi chú", status: "completed" }, { title: "Tóm tắt", status: "completed" }] },
  ]);
});

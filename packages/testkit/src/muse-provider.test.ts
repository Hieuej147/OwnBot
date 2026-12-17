import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { CliSessionMissingError, type ProviderEvent } from "@ownbot/adapter-kit";
import { PROVIDER_SESSIONS, createProviderMcpBridge } from "@ownbot/adapters";
import { openMcpRelay } from "../../../apps/agent-computer/src/mcp-relay.ts";
import { devicePrompt } from "../../../apps/agent-computer/src/msp-sign-in.ts";
import { fakeProviderCli, localLaunch, memoryProviderProcess, recordingTools } from "./provider-fakes.ts";

const muse = PROVIDER_SESSIONS.muse!;
const logFile = () => join(mkdtempSync(join(tmpdir(), "ownbot-muse-")), "log.jsonl");
const entries = (file: string) => readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);

test("Muse restores the asking mode before using a resumed session", async () => {
  const requests: Record<string, unknown>[] = [];
  const session = await muse({
    launch: async () => memoryProviderProcess((send) => (frame) => {
      if (frame.id === undefined) return;
      requests.push(frame);
      const result = frame.method === "initialize"
        ? { schema: { version: 1, fingerprint: "fake" }, grantedCapabilities: [], sessionDurability: "durable" }
        : frame.method === "session/resume"
          ? { session: { sessionId: "saved", approvalMode: { mode: "allowAll", source: "replay", lastCommandId: null } } }
          : { status: "accepted", effectiveMode: { mode: "promptUnmatched" } };
      send({ jsonrpc: "2.0", id: frame.id, result });
    }),
    tools: recordingTools(), sessionId: "saved", signal: new AbortController().signal,
  });
  try {
    expect(requests).toContainEqual(expect.objectContaining({
      method: "session/setApprovalMode", params: expect.objectContaining({ sessionId: "saved", mode: "promptUnmatched" }),
    }));
  } finally {
    await session.close();
  }
});

test("Muse uses the counted-once prompt total when the server also reports cache counters", async () => {
  const signal = new AbortController().signal;
  const session = await muse({
    launch: async () => memoryProviderProcess((send) => (frame) => {
      if (frame.id === undefined) return;
      if (frame.method === "initialize") {
        send({ jsonrpc: "2.0", id: frame.id, result: { schema: { version: 1, fingerprint: "fake" }, grantedCapabilities: [] } });
      } else if (frame.method === "session/start") {
        send({ jsonrpc: "2.0", id: frame.id, result: { status: "accepted" } });
      } else if (frame.method === "turn/start") {
        const { sessionId, commandId: turnId } = frame.params as { sessionId: string; commandId: string };
        send({ jsonrpc: "2.0", id: frame.id, result: { status: "accepted", turnId } });
        send({ jsonrpc: "2.0", method: "session/tokenUsage", params: {
          sessionId, turnId, cumulative: { promptTokens: 30, outputTokens: 3, cacheReadTokens: 20, cacheWriteTokens: 4, totalTokens: 33 },
        } });
        send({ jsonrpc: "2.0", method: "turn/completed", params: { sessionId, turnId, terminal: "completed" } });
      }
    }),
    tools: recordingTools(), signal,
  });
  const events: ProviderEvent[] = [];
  try {
    for await (const event of session.turn({ text: "hello", signal })) events.push(event);
  } finally {
    await session.close();
  }
  expect(events).toContainEqual({ type: "usage", usage: { model: "muse", inputTokens: 30, outputTokens: 3, costUsd: null } });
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

test.each([true, false])("a Muse turn asks for the command (allowed: %s), decides it once and reaches OwnBot's tools", async (allowed) => {
  const log = logFile();
  const { tools, relay } = await relayed();
  const session = await muse({ launch: localLaunch(fakeProviderCli("muse"), log, relay), tools, instructions: "Be brief.", model: "muse-fake", thinkingLevel: "none", signal: new AbortController().signal });
  const events: ProviderEvent[] = [];
  for await (const event of session.turn({ text: "hello", signal: new AbortController().signal })) {
    events.push(event);
    if (event.type === "permission") await session.answerPermission(event.request.requestId, allowed);
  }
  await session.close();

  expect(events[0]).toMatchObject({ type: "session" });
  expect(events).toContainEqual({ type: "reasoning", delta: "considering" });
  expect(events.flatMap((event) => event.type === "permission" ? [[event.request.tool, event.request.input]] : [])).toEqual([["Bash", { command: "printf ok" }]]);
  expect(events.flatMap((event) => event.type === "text" ? [event.delta] : []).join("")).toBe(`You said hello. ${allowed ? "Ran it." : "Skipped it."}`);
  expect(events.slice(-2)).toEqual([{ type: "usage", usage: { model: "muse-fake", inputTokens: 6, outputTokens: 3, costUsd: null } }, { type: "done" }]);
  expect(events).toContainEqual({ type: "context_usage", usedTokens: 46, contextWindow: 100 });
  expect(tools.calls).toEqual([["get_current_time", {}]]);
  const logged = entries(log);
  expect(logged[0]).toEqual({ argv: ["serve", "--trust-workspace", "--disable-sandbox"], key: null });
  expect(logged).toContainEqual({ initialize: { requestedCapabilities: ["sessionMcp"] } });
  expect(logged).toContainEqual({ effort: "none" });
  const sessionId = (events[0] as { sessionId: string }).sessionId;
  expect(logged).toContainEqual({ "session/start": { sessionId, workspaceRoot: "/workspace", modelId: "muse-fake", mcp: "streamableHttp" } });
  // Only a one-time approval or a denial is chosen; the instructions are the first block of the first turn.
  expect(logged.find((entry) => "choice" in entry)).toMatchObject({
    choice: allowed ? "yes" : "no", blocks: 2,
    tool: { status: 200, result: { content: [{ type: "text", text: "12:00" }], isError: false } },
  });
});

test("Muse requires approval for a network subject without a read operation", async () => {
  const log = logFile();
  const { tools, relay } = await relayed();
  const signal = new AbortController().signal;
  const session = await muse({ launch: localLaunch(fakeProviderCli("muse"), log, relay), tools, signal });
  const requests = [];
  try {
    for await (const event of session.turn({ text: "network approval", signal })) {
      if (event.type !== "permission") continue;
      requests.push(event.request);
      await session.answerPermission(event.request.requestId, false);
    }
  } finally { await session.close(); }
  expect(requests).toEqual([expect.objectContaining({ tool: "run_agent_tool", input: { kind: "network", url: "https://example.com:443" } })]);
  expect(entries(log)).toContainEqual(expect.objectContaining({ choice: "no" }));
});

test("a Muse session is resumed by its id, and one Muse no longer has is reported", async () => {
  const log = logFile();
  const { tools, relay } = await relayed();
  const launch = localLaunch(fakeProviderCli("muse"), log, relay);
  const resumed = await muse({ launch, tools, sessionId: "0190-old-session", model: "new-model", signal: new AbortController().signal });
  await resumed.close();
  await expect(muse({ launch, tools, sessionId: "missing-session", signal: new AbortController().signal })).rejects.toBeInstanceOf(CliSessionMissingError);
  expect(entries(log).filter((entry) => "session/resume" in entry || "model" in entry)).toEqual([
    { "session/resume": { sessionId: "0190-old-session", workspaceRoot: null, modelId: null, mcp: "streamableHttp" } },
    { model: { providerId: "meta", modelId: "new-model" } },
    { "session/resume": { sessionId: "missing-session", workspaceRoot: null, modelId: null, mcp: "streamableHttp" } },
  ]);
});

const signIn = fileURLToPath(new URL("../../../apps/agent-computer/src/msp-sign-in.ts", import.meta.url));
async function runSignIn(extra: string[], mode: string[] = []) {
  const log = logFile();
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", signIn, ...mode, process.execPath, fakeProviderCli("muse"), ...extra], {
    env: { PATH: process.env.PATH ?? "", FAKE_PROVIDER_LOG: log, META_API_KEY: "must-not-pass" }, stdio: ["pipe", "pipe", "ignore"],
  });
  let stdout = "";
  child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
  const code = await new Promise((resolve) => child.once("close", resolve));
  return { code, stdout, logged: entries(log) };
}

test("the Muse sign-in prints the device page and code, and ends with Meta's answer", async () => {
  const granted = await runSignIn([]);
  expect(granted.code).toBe(0);
  expect(granted.stdout).toBe("Open https://www.meta.ai/device and enter the code.\nDevice code: WXYZ-1234\nSigned in.\n");
  // The sign-in host gets no key and asks for the experimental login methods.
  expect(granted.logged[0]).toMatchObject({ key: null });
  expect(granted.logged).toContainEqual({ initialize: { experimentalApi: true } });
  const refused = await runSignIn(["--refuse"]);
  expect(refused.code).toBe(1);
  expect(refused.stdout).toContain("The sign-in was not granted: no payment method");
  expect(devicePrompt({ verificationUrl: "http://www.meta.ai/device", userCode: "AB12" })).toBeUndefined();
  expect(devicePrompt({ verificationUrl: "https://www.meta.ai/device", userCode: "bad code" })).toBeUndefined();
});

test("the Muse status check asks the host for its account and exits 0 only when one is signed in", async () => {
  expect((await runSignIn(["--signed-in"], ["--status"])).code).toBe(0);
  const signedOut = await runSignIn([], ["--status"]);
  expect(signedOut.code).toBe(1);
  // Only the account is read: no device code is asked for.
  expect(signedOut.stdout).toBe("");
});

test("Muse todo lists of the session become whole plans, and an emptied list is no plan", async () => {
  const signal = new AbortController().signal;
  const session = await muse({
    launch: async () => memoryProviderProcess((send) => (frame) => {
      if (frame.id === undefined) return;
      if (frame.method === "initialize") {
        send({ jsonrpc: "2.0", id: frame.id, result: { schema: { version: 1, fingerprint: "fake" }, grantedCapabilities: [] } });
      } else if (frame.method === "session/start") {
        send({ jsonrpc: "2.0", id: frame.id, result: { status: "accepted" } });
      } else if (frame.method === "turn/start") {
        const { sessionId, commandId: turnId } = frame.params as { sessionId: string; commandId: string };
        send({ jsonrpc: "2.0", id: frame.id, result: { status: "accepted", turnId } });
        const todos = (items: unknown[], id = sessionId) => send({ jsonrpc: "2.0", method: "session/todoListChanged", params: { sessionId: id, items, revision: 1 } });
        todos([{ text: "Đọc yêu cầu", status: "inProgress", activeForm: "Reading" }, { text: "Trả lời", status: "pending" }]);
        todos([{ text: "Other session", status: "pending" }], "another-session");
        todos([{ text: "Đọc yêu cầu", status: "completed" }, { text: "Trả lời", status: "cancelled" }]);
        todos([]);
        send({ jsonrpc: "2.0", method: "turn/completed", params: { sessionId, turnId, terminal: "completed" } });
      }
    }),
    tools: recordingTools(), signal,
  });
  const plans: unknown[] = [];
  try {
    for await (const event of session.turn({ text: "hello", signal })) if (event.type === "plan") plans.push(event.plan);
  } finally {
    await session.close();
  }
  expect(plans).toEqual([
    { steps: [{ title: "Đọc yêu cầu", status: "in_progress" }, { title: "Trả lời", status: "pending" }] },
    { steps: [{ title: "Đọc yêu cầu", status: "completed" }, { title: "Trả lời", status: "cancelled" }] },
  ]);
});

import { describe, expect, test, vi } from "vitest";
import { GuardedHttpError, guardedRequest } from "@ownbot/adapters";
import type { BaseEvent } from "@ag-ui/core";
import { parseRemoteAgentSettings } from "../env.ts";
import type { RunInput } from "./agent-runtime.ts";
import { testRemoteAgentConnection } from "./remote-connection-test.ts";
import { createRemoteAgUiRuntime } from "./remote-runtime.ts";

vi.mock("@ownbot/adapters", async (importOriginal) => ({
  ...await importOriginal<typeof import("@ownbot/adapters")>(),
  guardedRequest: vi.fn(),
}));

const origin = "https://agent.example";
const envSettings = parseRemoteAgentSettings({
  REMOTE_AGENT_CREDENTIALS: JSON.stringify({ [origin]: { header: "Authorization", value: "Bearer env_credential_value" } }),
});

function stream(lines: string[], status = 200): Awaited<ReturnType<typeof guardedRequest>> {
  return {
    status, headers: new Headers(), address: "203.0.113.1",
    body: (async function* () {
      for (const line of lines) yield new TextEncoder().encode(line);
    })(),
  };
}

const data = (event: object) => `data: ${JSON.stringify(event)}\n\n`;
const started = { type: "RUN_STARTED", threadId: "t", runId: "r" };

describe("connection test", () => {
  test("posts one probe with the given credential and reports the opening event types", async () => {
    const request = vi.mocked(guardedRequest).mockReset().mockResolvedValueOnce(stream([
      data(started), data({ type: "TEXT_MESSAGE_START", messageId: "m", role: "assistant" }),
      data({ type: "TEXT_MESSAGE_CONTENT", messageId: "m", delta: "secret reply text" }), data({ type: "RUN_FINISHED" }),
    ])).mockResolvedValueOnce(stream([JSON.stringify({
      identity: { name: "Ledger\u202e\nAgent", description: "<b>Tracks</b> expenses\u0000.", version: "1.0" },
      custom: { ownbot: { hostTools: ["read_skill", "read_skill", ""] } },
    })]));
    const result = await testRemoteAgentConnection({
      endpointUrl: `${origin}/agent/`, settings: envSettings, credential: { header: "X-Api-Key", value: "typed_key_value_123" },
    });
    expect(result).toEqual({ ok: true, events: ["RUN_STARTED", "TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT"],
      identity: { name: "Ledger Agent", description: "Tracks expenses.", version: "1.0", hostTools: ["read_skill"] } });
    expect(JSON.stringify(result)).not.toContain("secret reply text");
    const [{ headers, signal, body }] = request.mock.calls[0]!;
    expect(headers).toMatchObject({ "X-Api-Key": "typed_key_value_123" });
    expect(headers).not.toHaveProperty("Authorization");
    const probe = JSON.parse(body ?? "{}");
    expect(probe.messages).toHaveLength(1);
    expect(probe.forwardedProps.ownbot).toEqual({ conversationId: probe.threadId, purpose: "control" });
    expect(request.mock.calls[1]?.[0]).toMatchObject({ method: "GET", url: `${origin}/agent/info`,
      headers: { "X-Api-Key": "typed_key_value_123" }, maxBodyBytes: 16_384, connectTimeoutMs: 3_000 });
    expect(request.mock.calls[1]?.[0].signal).not.toBe(signal);
    expect(signal?.aborted).toBe(true);
  });

  test.each([
    ["Authorization", "typed_key_value_123", "Bearer typed_key_value_123"],
    ["authorization", "typed_key_value_123", "Bearer typed_key_value_123"],
    ["Authorization", "Bearer typed_key_value_123", "Bearer typed_key_value_123"],
    ["Authorization", "Basic dXNlcjpwYXNz", "Basic dXNlcjpwYXNz"],
    ["X-Api-Key", "typed_key_value_123", "typed_key_value_123"],
  ])("sends a key typed for %s as that header expects (%s)", async (header, value, sent) => {
    const request = vi.mocked(guardedRequest).mockReset().mockResolvedValueOnce(stream([data(started), data({ type: "RUN_FINISHED" })]))
      .mockResolvedValueOnce(stream([], 404));
    await testRemoteAgentConnection({ endpointUrl: origin + "/", settings: envSettings, credential: { header, value } });
    expect(request.mock.calls.map(([call]) => call.headers?.[header])).toEqual([sent, sent]);
  });

  test("falls back to the host credential for the origin", async () => {
    const request = vi.mocked(guardedRequest).mockReset().mockResolvedValueOnce(stream([data(started), data({ type: "RUN_FINISHED" })]))
      .mockResolvedValueOnce(stream([], 404));
    expect(await testRemoteAgentConnection({ endpointUrl: `${origin}/`, settings: envSettings }))
      .toEqual({ ok: true, events: ["RUN_STARTED", "RUN_FINISHED"] });
    expect(request.mock.calls[0]![0].headers).toMatchObject({ Authorization: "Bearer env_credential_value" });
  });

  test.each([
    ["a refused key", stream([], 401), { ok: false, reason: "unauthorized", status: 401 }],
    ["a server error", stream([], 500), { ok: false, reason: "http_error", status: 500 }],
    ["a page that is not AG-UI", stream(["<html>hello</html>"]), { ok: false, reason: "not_agui" }],
  ])("reports %s", async (_label, response, expected) => {
    vi.mocked(guardedRequest).mockReset().mockResolvedValueOnce(response);
    expect(await testRemoteAgentConnection({ endpointUrl: `${origin}/`, settings: envSettings })).toEqual(expected);
  });

  test("maps transport failures and never dials a refused address", async () => {
    const request = vi.mocked(guardedRequest).mockReset()
      .mockRejectedValueOnce(new GuardedHttpError("connect_failed"))
      .mockRejectedValueOnce(new GuardedHttpError("address_not_allowed"));
    const settings = parseRemoteAgentSettings({});
    expect(await testRemoteAgentConnection({ endpointUrl: `${origin}/`, settings })).toEqual({ ok: false, reason: "unreachable" });
    expect(await testRemoteAgentConnection({ endpointUrl: `${origin}/`, settings })).toEqual({ ok: false, reason: "address_not_allowed" });
    expect(await testRemoteAgentConnection({ endpointUrl: "http://127.0.0.1:8124/", settings })).toEqual({ ok: false, reason: "address_not_allowed" });
    expect(request).toHaveBeenCalledTimes(2);
  });
});

describe("bot credential at dial time", () => {
  function run(credential: NonNullable<Parameters<typeof createRemoteAgUiRuntime>[0]["credential"]>) {
    const request = vi.mocked(guardedRequest).mockReset().mockResolvedValue(stream([data(started), data({ type: "RUN_FINISHED", threadId: "t", runId: "r" })]));
    const runtime = createRemoteAgUiRuntime({
      bot: { id: "bot", runtimeKind: "agui_remote", runtimeEndpointUrl: `${origin}/` }, settings: envSettings, credential,
    });
    const input = {
      threadId: "thread", runId: "run", messages: [], recordRunUsage: async () => {},
      dial: { govern: async (_host, execute) => execute({} as never), redeem: () => {} },
    } satisfies RunInput;
    const outbound: BaseEvent[] = [];
    return { request, outbound, done: runtime.run(input, async (event) => { outbound.push(event); }) };
  }

  test("the bot's saved key wins over the host's credential for the origin", async () => {
    const loader = vi.fn(async () => ({ header: "X-Api-Key", value: "bot_secret_value_123" }));
    const { request, done } = run(loader);
    await done;
    expect(loader).toHaveBeenCalledWith(expect.objectContaining({ id: "bot" }), origin);
    expect(request.mock.calls[0]![0].headers).toMatchObject({ "X-Api-Key": "bot_secret_value_123" });
    expect(request.mock.calls[0]![0].headers).not.toHaveProperty("Authorization");
  });

  test("without a saved key the host's credential applies", async () => {
    const { request, done } = run(async () => undefined);
    await done;
    expect(request.mock.calls[0]![0].headers).toMatchObject({ Authorization: "Bearer env_credential_value" });
  });

  test("a saved key that cannot be read refuses the run without dialing", async () => {
    const { request, outbound, done } = run(async () => { throw new Error("decrypt failed"); });
    await done;
    expect(request).not.toHaveBeenCalled();
    expect(outbound).toEqual([expect.objectContaining({ type: "RUN_ERROR", code: "refused" })]);
  });
});

describe("connection test identity from GET /info", () => {
  async function identityFrom(info: Awaited<ReturnType<typeof guardedRequest>> | Error, endpointUrl = `${origin}/agent/`) {
    const request = vi.mocked(guardedRequest).mockReset().mockResolvedValueOnce(stream([data(started), data({ type: "RUN_FINISHED" })]));
    if (info instanceof Error) request.mockRejectedValueOnce(info);
    else request.mockResolvedValueOnce(info);
    const result = await testRemoteAgentConnection({ endpointUrl, settings: envSettings });
    expect(result.ok).toBe(true);
    return result.ok ? result.identity : undefined;
  }

  test("a missing, malformed, oversized or failing /info leaves a passing test without identity", async () => {
    expect(await identityFrom(stream(["not found"], 404))).toBeUndefined();
    expect(await identityFrom(stream(["{\"identity\":"]))).toBeUndefined();
    expect(await identityFrom(stream([JSON.stringify({ identity: { name: 42 } })]))).toBeUndefined();
    expect(await identityFrom(new GuardedHttpError("too_large"))).toBeUndefined();
    expect(await identityFrom(new GuardedHttpError("connect_timeout"))).toBeUndefined();
  });

  test("names with control characters, markup or the credential come back as plain text", async () => {
    expect(await identityFrom(stream([JSON.stringify({ identity: { name: "\u0007Bell\u0000 Agent\u2066", description: "Uses env_credential_value <i>daily</i>" } })])))
      .toEqual({ name: "Bell Agent", description: "Uses daily" });
    expect(await identityFrom(stream([JSON.stringify({ identity: { name: "\u0000\n<b></b>" } })]))).toBeUndefined();
  });

  test("reads a CopilotKit runtime info agent when it is the only one or its key is in the endpoint path", async () => {
    const agent = (name: string) => ({ name, className: "LangGraphAgent", description: `${name} helps.` });
    expect(await identityFrom(stream([JSON.stringify({ version: "1.50.0", agents: { ledger: agent("Ledger") } })])))
      .toEqual({ name: "Ledger", description: "Ledger helps." });
    const agents = { ledger: agent("Ledger"), travel: agent("Travel") };
    expect(await identityFrom(stream([JSON.stringify({ version: "1.50.0", agents })]), `${origin}/agent/travel`))
      .toEqual({ name: "Travel", description: "Travel helps." });
    expect(await identityFrom(stream([JSON.stringify({ version: "1.50.0", agents })]))).toBeUndefined();
  });

  test("the agent's own AG-UI identity wins over a runtime info agent", async () => {
    expect(await identityFrom(stream([JSON.stringify({ identity: { name: "Own" }, agents: { a: { name: "Listed", description: "" } } })])))
      .toEqual({ name: "Own" });
  });
});

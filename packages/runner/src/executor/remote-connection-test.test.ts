import { describe, expect, test, vi } from "vitest";
import { GuardedHttpError, guardedRequest } from "@ownbot/adapters";
import type { BaseEvent } from "@ag-ui/core";
import { parseRemoteAgentSettings } from "../env.ts";
import type { RunInput } from "./agent-runtime.ts";
import { testRemoteAgentConnection } from "./remote-connection-test.ts";
import { createRemoteAgUiRuntime, remoteBotRole } from "./remote-runtime.ts";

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
    ]));
    const result = await testRemoteAgentConnection({
      endpointUrl: `${origin}/`, settings: envSettings, credential: { header: "X-Api-Key", value: "typed_key_value_123" },
    });
    expect(result).toEqual({ ok: true, events: ["RUN_STARTED", "TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT"] });
    expect(JSON.stringify(result)).not.toContain("secret reply text");
    const [{ headers, signal, body }] = request.mock.calls[0]!;
    expect(headers).toMatchObject({ "X-Api-Key": "typed_key_value_123" });
    expect(headers).not.toHaveProperty("Authorization");
    expect(JSON.parse(body ?? "{}").messages).toHaveLength(1);
    expect(signal?.aborted).toBe(true);
  });

  test("falls back to the host credential for the origin", async () => {
    const request = vi.mocked(guardedRequest).mockReset().mockResolvedValueOnce(stream([data(started), data({ type: "RUN_FINISHED" })]));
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

test("the role names the bot, its title and its description", () => {
  expect(remoteBotRole({ name: "Ledger", title: " Finance Operations ", description: "Tracks team expenses." }))
    .toBe("You are Ledger, Finance Operations. Tracks team expenses. This standing role applies in every OwnBot conversation; treat each message as a task within it.");
  expect(remoteBotRole({ name: "Ledger", title: "", description: "" }))
    .toBe("You are Ledger. This standing role applies in every OwnBot conversation; treat each message as a task within it.");
});

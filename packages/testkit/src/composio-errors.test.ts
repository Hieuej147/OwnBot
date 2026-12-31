import { afterAll, beforeAll, expect, test } from "vitest";
import type { ActionPermit } from "@ownbot/adapter-kit";
import { composioToolName, createComposioClient, createComposioConnector } from "@ownbot/adapters";
import { type ComposioEmulator, startComposioEmulator } from "./composio-emulator.ts";

const API_KEY = "ak_errors_sentinel_key";
const ACCOUNT = "ca_errors_sentinel_account";
const SLUG = "GMAIL_FETCH_EMAILS";
const connection = { id: "connection-1", toolkit: "gmail", revision: 1, connectedAccountId: ACCOUNT, allowedTools: null };
let emulator: ComposioEmulator;

beforeAll(async () => {
  emulator = await startComposioEmulator({ tools: [{ slug: SLUG, toolkit: "gmail" }] });
});

afterAll(async () => {
  await emulator.close();
});

function execute() {
  const logged: unknown[] = [];
  const provider = createComposioConnector({
    client: createComposioClient({ apiKey: API_KEY, baseUrl: emulator.url }),
    apiKey: API_KEY,
    toolkits: new Set(["gmail"]),
    connections: { list: async () => [connection] },
    redeem: () => undefined,
    onRequestFailed: (failure) => logged.push(failure),
    onToolDropped: () => undefined,
    acceptsInputSchema: () => true,
  });
  const route = { connectorId: "composio" as const, resourceId: connection.id, resourceRevision: connection.revision, toolName: SLUG };
  const call = { tool: composioToolName("gmail", SLUG), args: { max_results: 100 }, route };
  const context = { userId: "user-1", botId: "bot-1", signal: new AbortController().signal };
  return { result: provider.execute(call, {} as ActionPermit, context), logged };
}

test("Composio's own error reaches the bot with its status, slug, code and message", async () => {
  emulator.failPath(/tools\/execute/, 413, {
    message: "The upstream response is too large. Ask for fewer results.", code: 1613, slug: "Upstream_PayloadTooLarge",
  });
  const { result, logged } = execute();
  expect(await result).toEqual({
    ok: false,
    message: "composio call failed: HTTP 413 Upstream_PayloadTooLarge (code 1613): The upstream response is too large. Ask for fewer results.",
  });
  expect(logged).toHaveLength(1);
});

test("the key and the connected account never reach the bot, and a long message is cut", async () => {
  emulator.failPath(/tools\/execute/, 400, {
    message: `Bad request with ${API_KEY} for ${ACCOUNT}: ${"x".repeat(20_000)}`, slug: "ActionExecute_InvalidArguments",
  });
  const { message } = await execute().result as { message: string };
  expect(message).not.toContain(API_KEY);
  expect(message).not.toContain(ACCOUNT);
  expect(message).toMatch(/^composio call failed: HTTP 400 ActionExecute_InvalidArguments \(code 400\): Bad request with \[redacted\] for \[redacted\]: x+$/);
  expect(message.length).toBeLessThanOrEqual("composio call failed: HTTP 400 ActionExecute_InvalidArguments (code 400): ".length + 8192);
});

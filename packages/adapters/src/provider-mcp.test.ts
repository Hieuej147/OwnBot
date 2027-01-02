import { expect, test, vi } from "vitest";
import { z } from "zod";
import { createProviderMcpBridge, listedProviderMcpTool, portableToolSchema, providerMcpToolSchema } from "./provider-mcp.ts";
import { AGENT_STDIO_MAX_CHUNK } from "@ownbot/adapter-kit";
import { HTML_RENDER_ARGUMENT_MAX_BYTES, HTML_RENDER_MAX_CHARS } from "../../contracts/src/a2ui.ts";

test.each(["ui_show", "html_render"])("Claude eagerly loads %s", (name) => {
  expect(listedProviderMcpTool({
    name, description: "Show an inline visual", inputSchema: { type: "object" },
  })).toMatchObject({ _meta: { "anthropic/alwaysLoad": true } });
});

test("the HTTP bridge delivers a page argument at its character cap with worst-case JSON escapes", async () => {
  const args = { title: "Demo", summary: "An example page.", html: "\u001f".repeat(HTML_RENDER_MAX_CHARS) };
  const bridge = await createProviderMcpBridge({
    signal: new AbortController().signal,
    tools: [{ name: "html_render", description: "Show a page", inputSchema: { type: "object" } }],
    call: async (tool, input) => ({ text: JSON.stringify({ tool, unchanged: input?.html === args.html }), error: false }),
  });
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "html_render", arguments: args } });
  expect(Buffer.byteLength(body)).toBeLessThan(HTML_RENDER_ARGUMENT_MAX_BYTES);
  const response = await bridge.request(new Request("http://ownbot.relay/mcp/ownbot", {
    method: "POST", headers: { authorization: `Bearer ${bridge.token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body,
  }));
  expect(response.status).toBe(200);
  const parsed = z.object({ result: z.object({ content: z.tuple([z.object({ text: z.string() })]) }) }).parse(await response.json());
  expect(JSON.parse(parsed.result.content[0].text)).toEqual({ tool: "html_render", unchanged: true });
});

test("the HTTP relay passes a large text result whole so the provider's harness can bound it", async () => {
  const text = JSON.stringify({ text: "\"📝".repeat(10_000) });
  const bridge = await createProviderMcpBridge({
    signal: new AbortController().signal,
    tools: [{ name: "computer_observe", description: "Observe", inputSchema: { type: "object" } }],
    call: async () => ({ text, error: false }),
  });
  const response = await bridge.request(new Request("http://ownbot.relay/mcp/ownbot_browser", {
    method: "POST",
    headers: { authorization: `Bearer ${bridge.token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "computer_observe" } }),
  }));
  const [{ text: received }] = JSON.parse(await response.text()).result.content;
  expect(received).toBe(text);
});

test.each([
  { text: "Desktop screenshot", image: { data: "YWJj".repeat(20_000), mimeType: "image/jpeg" as const }, error: false },
])("the HTTP relay returns a structured truncation marker when an image result exceeds the frame limit", async (outcome) => {
  const bridge = await createProviderMcpBridge({
    signal: new AbortController().signal,
    tools: [{ name: "computer_observe", description: "Observe", inputSchema: { type: "object" } }],
    call: async () => outcome,
  });
  const response = await bridge.request(new Request("http://ownbot.relay/mcp/ownbot_browser", {
    method: "POST",
    headers: { authorization: `Bearer ${bridge.token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "computer_observe" } }),
  }));
  const body = await response.text();
  expect(Buffer.byteLength(body)).toBeLessThanOrEqual(AGENT_STDIO_MAX_CHUNK);
  const [{ text }] = JSON.parse(body).result.content;
  expect(JSON.parse(text)).toMatchObject({ truncated: true });
});

test("the bridge lists and routes tools only in their own namespace", async () => {
  const call = vi.fn(async (_name: string, _args: Record<string, unknown> | undefined) => ({ text: "ok", error: false }));
  const inputSchema = { type: "object" as const };
  const bridge = await createProviderMcpBridge({
    signal: new AbortController().signal, call,
    tools: ["tool_search", "browser_snapshot", "computer_act", "request_takeover"].map(
      (name) => ({ name, description: name, inputSchema }),
    ),
  });
  const rpc = async (path: string, method: string, params = {}) => {
    const response = await bridge.request(new Request(`http://ownbot.relay${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${bridge.token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }));
    expect(response.status).toBe(200);
    return z.object({ result: z.unknown() }).parse(await response.json()).result;
  };
  const main = "/mcp/ownbot";
  const browser = "/mcp/ownbot_browser";
  expect(await rpc(main, "tools/list")).toMatchObject({ tools: [{ name: "tool_search" }] });
  expect(await rpc(browser, "tools/list")).toMatchObject({
    tools: [{ name: "browser_snapshot" }, { name: "computer_act" }, { name: "request_takeover" }],
  });
  expect(await rpc(main, "tools/call", { name: "request_takeover" })).toMatchObject({ isError: true });
  expect(await rpc(browser, "tools/call", { name: "request_takeover", arguments: {} })).toMatchObject({ isError: false });
  expect(call).toHaveBeenCalledExactlyOnceWith("request_takeover", {});
});

/** Every `items` in a schema, wherever it is nested. */
function itemsOf(schema: unknown): unknown[] {
  if (Array.isArray(schema)) return schema.flatMap(itemsOf);
  if (!schema || typeof schema !== "object") return [];
  const entries = Object.entries(schema);
  return [...entries.filter(([key]) => key === "items").map(([, value]) => value), ...entries.flatMap(([, value]) => itemsOf(value))];
}

test("a tuple's items reach the provider as one schema, which Codex accepts, not as a draft-07 array", () => {
  // send_message's recipient is a one-element tuple of uuids (packages/contracts bot-messaging.ts).
  const schema = providerMcpToolSchema(z.object({ recipientAgentIds: z.tuple([z.string().uuid()]), pair: z.tuple([z.string(), z.number()]) }));
  expect(itemsOf(schema).some(Array.isArray)).toBe(false);
  expect(schema.properties).toMatchObject({
    recipientAgentIds: { type: "array", items: { type: "string", format: "uuid" } },
    pair: { type: "array", items: { anyOf: [{ type: "string" }, { type: "number" }] } },
  });
});

test("a connector's JSON Schema is made portable the same way, and a property named items is left alone", () => {
  expect(portableToolSchema({ type: "object", properties: { items: { type: "array", items: [{ type: "string" }] } } }))
    .toEqual({ type: "object", properties: { items: { type: "array", items: { type: "string" } } } });
});

test("a reused free-form value keeps no reference to the union member the generator dropped", () => {
  const anything = z.unknown();
  const schema = providerMcpToolSchema(z.object({
    id: z.string().min(1),
    data: z.union([z.object({ path: z.string() }), anything]),
    value: anything,
    sameId: z.object({ nested: z.array(anything) }),
  }));
  const references = (value: unknown): string[] => !value || typeof value !== "object" ? []
    : Object.entries(value).flatMap(([key, entry]) => key === "$ref" && typeof entry === "string" ? [entry] : references(entry));
  expect(references(schema)).toEqual([]);
  expect(schema.properties).toMatchObject({ value: {}, sameId: { properties: { nested: { type: "array" } } } });
});

test("a reference whose target exists is kept", () => {
  const id = z.string().min(1);
  expect(providerMcpToolSchema(z.object({ first: id, second: id })).properties)
    .toEqual({ first: { type: "string", minLength: 1 }, second: { $ref: "#/properties/first" } });
});

test.each(["my_computer_screenshot", "my_computer_click"])("the HTTP relay carries a paired computer PNG from %s larger than a regular tool result", async (name) => {
  const image = { data: Buffer.alloc(80 * 1024).toString("base64"), mimeType: "image/png" as const };
  const bridge = await createProviderMcpBridge({
    signal: new AbortController().signal,
    tools: [{ name, description: "Take a screenshot", inputSchema: { type: "object" } }],
    call: async () => ({ text: "Desktop screenshot", error: false, image }),
  });
  const response = await bridge.request(new Request("http://ownbot.relay/mcp/ownbot", {
    method: "POST",
    headers: { authorization: `Bearer ${bridge.token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } }),
  }));
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ result: { content: [
    { type: "text", text: "Desktop screenshot" }, { type: "image", ...image },
  ] } });
});

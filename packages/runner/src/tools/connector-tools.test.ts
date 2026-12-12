import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest";
import type { ActionPermit, ConnectorProvider, ConnectorRoute, ConnectorTool } from "@ownbot/adapter-kit";
import { type Policy, defaultPolicy } from "@ownbot/contracts";
import { captureLogs } from "../logging/memory-sink.ts";
import { permittedToolNames } from "./governed.ts";
import { type ConnectorSpec, combineConnectorTools, createConnectorToolSource } from "./connectors/source.ts";
import { type ToolCallContext, ToolCallError, ToolRefusedError } from "./types.ts";

/**
 * The shared frame every connector provider plugs into (MCP, Composio, the next one): what it decides
 * once for all of them. Provider-specific behaviour is covered by the Postgres tests of each provider.
 */

const scope = { userId: "u1", botId: "b1" };
const signal = () => new AbortController().signal;

const route = (group: string, toolName: string): ConnectorRoute => ({ connectorId: "mcp", resourceId: "r1", resourceRevision: 3, toolName, catalogGroup: group });
const tool = (name: string, fields: Partial<ConnectorTool> = {}): ConnectorTool => ({
  name,
  description: `Does ${name}`,
  inputSchema: { type: "object", properties: { q: { type: "string" } }, additionalProperties: false },
  route: route("docs", name.split("__").at(-1)!),
  ...fields,
});

function fakeSpec(tools: ConnectorTool[], execute: ConnectorProvider["execute"] = async () => ({ ok: true, data: { done: true } })) {
  const redeems: unknown[] = [];
  const spec: ConnectorSpec = {
    id: "fake",
    provider: (redeem) => {
      redeems.push(redeem);
      return { discoverTools: async () => tools, execute };
    },
    policyScope: (server) => ({ server }),
    target: (r) => ({ server: r.catalogGroup!, serverId: r.resourceId!, serverRevision: String(r.resourceRevision) }),
    shortensNames: false,
  };
  return { spec, redeems };
}

const callContext = (): ToolCallContext => ({ signal: signal(), redeem: () => undefined }) as unknown as ToolCallContext;
const permit = {} as ActionPermit;

afterEach(() => {
  vi.restoreAllMocks();
});

describe("createConnectorToolSource", () => {
  test("every provider's tool is a remote's word: schema checked, intent from the hint only, always in the ledger", async () => {
    const { spec } = fakeSpec([tool("mcp__docs__read", { readOnly: true }), tool("mcp__docs__write")]);
    const [read, write] = await createConnectorToolSource(spec)({ ...scope, signal: signal() });

    expect(read).toMatchObject({ name: "mcp__docs__read", intent: "read", recordsEffect: true });
    expect(write).toMatchObject({ name: "mcp__docs__write", intent: "write", recordsEffect: true });
    expect(read!.inputSchema.safeParse({ q: "a" }).success).toBe(true);
    expect(read!.inputSchema.safeParse({ other: 1 }).success).toBe(false);
    expect(read!.connector).toEqual({ provider: "fake", group: "docs", remoteName: "read", shortensNames: false, policyScope: { server: "docs" } });
    expect(read!.describe({}, {} as never)).toEqual({ server: "docs", serverId: "r1", serverRevision: "3" });
  });

  test("listing holds no permit; a call goes to the provider with the gateway's redeem and the run's signal", async () => {
    const execute = vi.fn<ConnectorProvider["execute"]>(async () => ({ ok: true, data: "result" }));
    const { spec, redeems } = fakeSpec([tool("mcp__docs__write")], execute);
    const [write] = await createConnectorToolSource(spec)({ ...scope, signal: signal() });
    expect(() => (redeems[0] as (permit: ActionPermit) => void)(permit)).toThrow("fake discovery holds no permit");

    const context = callContext();
    expect(await write!.execute({ q: "tiếng Việt" }, permit, context)).toBe("result");
    expect(redeems[1]).toBe(context.redeem);
    expect(execute).toHaveBeenCalledWith(
      { tool: "mcp__docs__write", args: { q: "tiếng Việt" }, route: route("docs", "write") },
      permit,
      { ...scope, signal: context.signal },
    );
  });

  test("a refusal ends as refused (the effect is denied); any other failure as failed, with the provider's fixed text", async () => {
    const refusing = fakeSpec([tool("mcp__docs__a")], async () => ({ ok: false, refused: true, message: "not available" }));
    const [a] = await createConnectorToolSource(refusing.spec)({ ...scope, signal: signal() });
    await expect(a!.execute({}, permit, callContext())).rejects.toThrowError(new ToolRefusedError("not available"));

    const failing = fakeSpec([tool("mcp__docs__b")], async () => ({ ok: false, message: "call failed: timeout" }));
    const [b] = await createConnectorToolSource(failing.spec)({ ...scope, signal: signal() });
    const error = await b!.execute({}, permit, callContext()).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(ToolCallError);
    expect(error).not.toBeInstanceOf(ToolRefusedError);
    expect(error).toMatchObject({ code: "failed", message: "call failed: timeout" });
  });

  test("a provider that shortens names says so, for the approval to carry the real one", async () => {
    const { spec } = fakeSpec([tool("composio__gh__LONG_abc123", { route: route("gh", "GITHUB_A_VERY_LONG_SLUG") })]);
    const [shortened] = await createConnectorToolSource({ ...spec, shortensNames: true })({ ...scope, signal: signal() });
    expect(shortened!.connector).toMatchObject({ remoteName: "GITHUB_A_VERY_LONG_SLUG", shortensNames: true });
  });

  test("the policy matches a connector tool on the source its provider names, whatever the provider", async () => {
    const { spec } = fakeSpec([tool("composio__gh__READ", { readOnly: true, route: route("gh", "READ") })]);
    const tools = await createConnectorToolSource({ ...spec, policyScope: (composioToolkit) => ({ composioToolkit }) })({ ...scope, signal: signal() });
    const policy: Policy = defaultPolicy({
      personalRules: [
        { id: "r1", botId: null, effect: "allow", match: { intents: ["read"] }, label: "reads" },
        { id: "r2", botId: null, effect: "deny", match: { composioToolkits: ["gh"] }, label: "no gh" },
      ],
    });
    expect(permittedToolNames(policy, "person", tools)).toEqual(new Set());
  });
});

describe("combineConnectorTools", () => {
  const source = (id: string, names: string[]) => ({ id, tools: createConnectorToolSource({ ...fakeSpec(names.map((name) => tool(name))).spec, id }) });

  test("lists every provider in parallel and keeps all their tools", async () => {
    const combined = combineConnectorTools([source("mcp", ["mcp__docs__a"]), source("composio", ["composio__gh__B"])]);
    expect((await combined({ ...scope, signal: signal() })).map((entry) => [entry.name, entry.connector?.provider])).toEqual([
      ["mcp__docs__a", "mcp"],
      ["composio__gh__B", "composio"],
    ]);
  });

  test("a provider that throws leaves only its own tools out, and is logged without its message", async () => {
    const logs = captureLogs();
    onTestFinished(logs.restore);
    const broken = { id: "broken", tools: async () => Promise.reject(new TypeError("secret detail in a message")) };
    const combined = combineConnectorTools([broken, source("mcp", ["mcp__docs__a"])]);

    expect((await combined({ ...scope, signal: signal() })).map((entry) => entry.name)).toEqual(["mcp__docs__a"]);
    expect(logs.events).toEqual([expect.objectContaining({ event: "connector.discovery_failed", provider: "broken", errorName: "TypeError" })]);
    expect(JSON.stringify(logs.events)).not.toContain("secret detail");
  });

  test("a name two providers give is dropped from both, never decided by listing order", async () => {
    const logs = captureLogs();
    onTestFinished(logs.restore);
    const combined = combineConnectorTools([source("one", ["x__same", "x__only_one"]), source("two", ["x__same"])]);

    expect((await combined({ ...scope, signal: signal() })).map((entry) => entry.name)).toEqual(["x__only_one"]);
    expect(logs.events.filter((entry) => entry.event === "connector.tool_dropped")).toHaveLength(2);
  });

  test("a stopped run stops the listing instead of being read as a failed provider", async () => {
    const controller = new AbortController();
    const stopping = {
      id: "slow",
      tools: async () => {
        controller.abort(new Error("run stopped"));
        throw new Error("aborted below");
      },
    };
    await expect(combineConnectorTools([stopping])({ ...scope, signal: controller.signal })).rejects.toThrow("run stopped");
  });
});

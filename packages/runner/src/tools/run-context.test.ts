import { readFileSync } from "node:fs";
import { describe, expect, test, vi } from "vitest";
import { z } from "zod";
import { providerMcpToolSchema } from "@ownbot/adapters";
import { HTML_RENDER_TOOL, UI_SHOW_TOOL, ProviderIdSchema, QueueBotMessageSchema, SEND_BOT_MESSAGE_TOOL, TOOL_CALL, TOOL_DESCRIBE, TOOL_SEARCH, TOOL_RESULT_MAX_BYTES, USER_COMPUTER_GUIDANCE, USER_COMPUTER_TOOLS, WriteFileArgsSchema, defaultPolicy } from "@ownbot/contracts";
import { decideAction } from "@ownbot/core";
import { defineTool } from "./define-tool.ts";
import { createToolRegistry, runTools } from "./governed.ts";
import { cliToolInstructions } from "./cli-instructions.ts";
import { uiShowHelp } from "../executor/ui-show-help.ts";
import type { ToolRegistry } from "./types.ts";

test("built-in parameter guidance appears in provider JSON Schema with its existing requirements", () => {
  expect(providerMcpToolSchema(QueueBotMessageSchema)).toMatchObject({
    required: ["recipientAgentIds", "text"],
    properties: {
      recipientAgentIds: { items: { format: "uuid" }, description: expect.stringContaining("list_agents") },
      replyToMessageId: { description: expect.stringContaining("deliveryId") },
    },
  });
  expect(providerMcpToolSchema(WriteFileArgsSchema)).toMatchObject({
    required: ["path", "content"],
    properties: { append: { type: "boolean", description: expect.stringContaining("append") } },
  });
});

test("every desktop tool parameter has a description in the provider JSON Schema", () => {
  const sandbox = { providerKind: "docker" } as const;
  const tools = createToolRegistry({ attachments: { store: {} as never, sandbox: sandbox as never, maxBytes: 1024 } })
    .filter(({ name }) => USER_COMPUTER_TOOLS.includes(name));
  expect(tools.map(({ name }) => name).sort()).toEqual([...USER_COMPUTER_TOOLS].sort());
  type Schema = {
    description?: string;
    properties?: Record<string, Schema>;
    items?: Schema;
    anyOf?: Schema[];
  };
  function check(schema: Schema, location: string) {
    for (const [field, property] of Object.entries(schema.properties ?? {})) {
      expect(property.description, `${location}.${field}`).toMatch(/\S/);
      check(property, `${location}.${field}`);
    }
    if (schema.items) check(schema.items, `${location}[]`);
    schema.anyOf?.forEach((option) => check(option, location));
  }
  for (const tool of tools) {
    const schema = (tool.jsonSchema ?? providerMcpToolSchema(tool.inputSchema)) as Schema;
    // Listing windows takes no input; every other desktop tool needs described parameters.
    if (tool.name !== "my_computer_windows") expect(Object.keys(schema.properties ?? {}).length || schema.anyOf?.length, tool.name).toBeGreaterThan(0);
    check(schema, tool.name);
  }
});

const entry = (name: string, exposure: "direct" | "deferred" = "direct") => defineTool({
  name, description: `Perform ${name}`, exposure,
  guidance: ["Check the result before reporting success."],
  inputSchema: z.object({ value: z.string() }).strict(), intent: "read", describe: () => ({}),
  async execute() { throw new Error("discovery must not execute a tool"); },
});
const allow = defaultPolicy({ personalRules: [{ id: "allow", effect: "allow", botId: null, label: "allow", match: {} }] });

test.each([UI_SHOW_TOOL, HTML_RENDER_TOOL])("%s bypasses change preferences and still honors explicit rules", async (name) => {
  const defaults = defaultPolicy();
  const preferences = { ...defaults.preferences, askBeforeChanges: true, autoReview: true };
  const at = runTools({ connectors: [], policy: defaultPolicy({ preferences }), mode: "rules", initiator: "person", cli: true, richUi: true });
  const tool = at.registry.find((entry) => entry.name === name)!;
  const reviewer = vi.fn(async () => ({ verdict: "needs_approval", reason: "Review requested", safety: "none", preApproved: false, failedClosed: false }) as const);
  const decide = (effect?: "ask" | "deny") => decideAction({
    context: { tool: tool.name, intent: tool.intent, botId: "bot", userId: "user", initiator: "person" },
    policy: defaultPolicy({ preferences, personalRules: effect ? [{ id: effect, effect, botId: null, label: effect, match: { tools: [name] } }] : [] }),
    args: {}, mode: "rules", reviewer,
  });
  expect(await decide()).toMatchObject({ decision: "allow", source: "default" });
  expect(await decide("ask")).toMatchObject({ decision: "ask", source: "rule" });
  expect(await decide("deny")).toMatchObject({ decision: "deny", source: "rule" });
  expect(reviewer).not.toHaveBeenCalled();
});

test("only eligible CLI runs list ui_show directly and in discovery", async () => {
  const run = (overrides: Partial<Parameters<typeof runTools>[0]>) => runTools({
    connectors: [entry("extra_tool", "deferred")], policy: allow, initiator: "person", cli: true, richUi: true,
    ...overrides,
  });
  expect(run({ connectors: [], policy: defaultPolicy(), mode: "rules" }).offered.has("ui_show")).toBe(true);
  const enabled = run({});
  expect(enabled.offered.has("ui_show")).toBe(true);
  expect(enabled.offered.has("html_render")).toBe(true);
  // ui_update and html_render (same "ui" area) also match the query; ui_show must rank first.
  expect(await browse(enabled, TOOL_SEARCH, { query: "ownbot.ui_show" })).toMatchObject({ tools: [{ id: "ui_show" }, { id: "ui_update" }, { id: "html_render" }] });
  // ui_show names html_render as its alternative, so it matches too; the exact id must rank first.
  expect(await browse(enabled, TOOL_SEARCH, { query: "ownbot.html_render" })).toMatchObject({ tools: [{ id: "html_render" }, { id: "ui_show" }] });
  for (const overrides of [{ richUi: false }, { cli: false }, { channelTask: true }, { messagingTurn: true }] as const) {
    const disabled = run(overrides);
    expect(disabled.registry.some(({ name }) => name === "ui_show")).toBe(false);
    expect(disabled.registry.some(({ name }) => name === "html_render")).toBe(false);
    expect(await browse(disabled, TOOL_SEARCH, { query: "ownbot.ui_show" })).toMatchObject({ tools: [] });
  }
});
const context = (base: ToolRegistry, connectors: ToolRegistry = []) => runTools({ base, connectors, policy: allow, initiator: "person" });
// Catalog handlers are called directly only in these discovery tests: they read a fixed list.
const browse = async (at: ReturnType<typeof context>, name: string, args: unknown) => at.registry.find((tool) => tool.name === name)!
  .execute(args, {} as never, { redeem() {} } as never);

test("remote discovery indexes only tools in the remote policy catalog", async () => {
  const at = runTools({ remote: true, connectors: [], policy: defaultPolicy({
    personalRules: [{ id: "deny-title", effect: "deny", botId: null, label: "Deny title changes", match: { tools: ["rename_thread"] } }],
  }), mode: "always_allow", initiator: "person" });
  expect([...at.offered].sort()).toEqual(["get_current_time", "read_tool_result", "ask_user", "ask_ui", TOOL_CALL, TOOL_DESCRIBE, TOOL_SEARCH].sort());
  expect(await browse(at, TOOL_SEARCH, { query: "get_current_time" })).toMatchObject({ tools: [{ id: "get_current_time" }] });
  expect(await browse(at, TOOL_SEARCH, { query: "rename_thread" })).toMatchObject({ tools: [] });
  expect(await browse(at, TOOL_SEARCH, { query: "run_command" })).toMatchObject({ tools: [] });
});

test("the continuation follows task update visibility for OwnBot and CLI bots", () => {
  for (const runtime of [{}, { cli: true }]) {
    for (const personalTask of [true, false]) {
      const { offered } = runTools({ ...runtime, taskThread: true, personalTask, connectors: [], policy: allow, initiator: "person" });
      expect(offered.has("task_update")).toBe(personalTask);
      expect(offered.has("task_continue")).toBe(personalTask);
    }
  }
});

test("remote private chat can discover history while group work and external senders cannot", async () => {
  const privateRun = runTools({ remote: true, connectors: [], policy: allow, mode: "always_allow", initiator: "person" });
  expect(await browse(privateRun, TOOL_DESCRIBE, { id: "history_read" }))
    .toMatchObject({ id: "history_read" });
  for (const overrides of [{ channelTask: true }, { messagingTurn: true }]) {
    const restricted = runTools({ remote: true, connectors: [], policy: allow, mode: "always_allow", initiator: "person", ...overrides });
    expect(restricted.registry.some(({ name }) => name === "history_read" || name === "history_search")).toBe(false);
  }
});

test("remote routine tools follow service availability and the routine update restriction", () => {
  const options = { remote: true, connectors: [], policy: allow, mode: "always_allow" as const };
  const names = (context: ReturnType<typeof runTools>) => context.registry.map(({ name }) => name);
  const scheduled = createToolRegistry({ schedules: {} as never });
  const routineTools = ["schedule_create", "schedule_list", "schedule_cancel"];
  expect(names(runTools({ ...options, initiator: "person" }))).not.toContain("schedule_create");
  expect(names(runTools({ ...options, initiator: "person", base: scheduled }))).toEqual(
    expect.arrayContaining([...routineTools, "schedule_update"]),
  );
  const routine = names(runTools({ ...options, initiator: "routine", base: scheduled }));
  expect(routine).toEqual(expect.arrayContaining(routineTools));
  expect(routine).toContain("report_outcome");
  expect(names(runTools({ ...options, initiator: "person", base: scheduled }))).not.toContain("report_outcome");
  expect(names(runTools({ ...options, initiator: "routine", messagingTurn: true, base: scheduled }))).not.toContain("report_outcome");
  expect(routine).not.toContain("schedule_update");
});

test("remote connectors use the policy filtered catalog and expose only discovery tools directly", async () => {
  const at = runTools({
    base: [], connectors: [entry("example_public"), entry("example_denied")], remote: true,
    policy: defaultPolicy({
      personalRules: [{ id: "deny-connector", effect: "deny", botId: null, label: "Deny connector", match: { tools: ["example_denied"] } }],
    }), mode: "always_allow", initiator: "person",
  });
  expect([...at.offered]).toEqual([TOOL_SEARCH, TOOL_DESCRIBE, TOOL_CALL]);
  expect(await browse(at, TOOL_DESCRIBE, { id: "example_public" })).toMatchObject({ id: "example_public" });
  await expect(browse(at, TOOL_DESCRIBE, { id: "example_denied" })).rejects.toMatchObject({ code: "unknown_tool" });
});

test("remote HTML is advertised only for an eligible rich UI chat", () => {
  const options = { base: [], connectors: [], policy: allow, initiator: "person" as const, remote: true };
  expect(runTools({ ...options, richUi: true }).offered.has(HTML_RENDER_TOOL)).toBe(true);
  expect(runTools({ ...options, richUi: false }).offered.has(HTML_RENDER_TOOL)).toBe(false);
  expect(runTools({ ...options, richUi: true, messagingTurn: true }).offered.has(HTML_RENDER_TOOL)).toBe(false);
});

test("remote questions are offered through the same governed form tools as CLI questions", () => {
  const remote = runTools({ remote: true, connectors: [], policy: allow, mode: "always_allow", initiator: "person" });
  expect([...remote.offered]).toEqual(expect.arrayContaining(["ask_user", "ask_ui"]));
});

test("remote memory tools require the endpoint's owner opt-in and keep external bindings separate", () => {
  const options = { remote: true, connectors: [], policy: allow, mode: "always_allow" as const, initiator: "person" as const };
  const names = (context: ReturnType<typeof runTools>) => context.registry.map(({ name }) => name);
  const memory = ["remember", "forget_memory", "search_memories"];
  expect(names(runTools(options))).not.toEqual(expect.arrayContaining(memory));
  expect(names(runTools({ ...options, remoteData: new Set(["memory"]) }))).toEqual(expect.arrayContaining(memory));
  expect(names(runTools({ ...options, remoteData: new Set(["memory"]), messagingTurn: true })))
    .not.toEqual(expect.arrayContaining(memory));
});

test("remote skill reading requires the endpoint's skill opt-in", async () => {
  const options = { remote: true, connectors: [], policy: allow, mode: "always_allow" as const, initiator: "person" as const };
  const disabled = runTools(options);
  const enabled = runTools({ ...options, remoteData: new Set(["skills"]) });
  await expect(browse(disabled, TOOL_DESCRIBE, { id: "read_skill" })).rejects.toMatchObject({ code: "unknown_tool" });
  expect(await browse(enabled, TOOL_DESCRIBE, { id: "read_skill" })).toMatchObject({ id: "read_skill" });
});

test("a remote agent gets only the basic OwnBot tools on every surface", () => {
  const sandbox = { providerKind: "docker" } as never;
  const base = createToolRegistry({ schedules: {} as never, sandbox, secretsKey: "fixture", attachments: { store: {} as never, sandbox, maxBytes: 1024 } });
  const options = { base, connectors: [], policy: allow, mode: "always_allow" as const, hasLease: true,
    remoteData: new Set(["memory", "skills", "attachments"] as const) };
  const withheld = [
    "task_create", "task_update", "task_continue",
    "run_command", "list_files", "read_file", "write_file", "command_job_status", "cancel_command_job", "attach_files",
    "browser_navigate", "browser_snapshot", "browser_act", "computer_act", "computer_observe", "computer_save_screenshot", "request_takeover",
    "request_secret", "secret_request", "list_secrets", "forget_secret", "create_skill", "update_skill",
    "rename_thread", "interrupt_agent", "await_event", "list_waits", "close_wait", "create_channel", "update_channel",
    "channel_add_member", "channel_remove_member", "channel_set_instructions",
    "channel_list_routines", "channel_create_routine", "channel_update_routine", "channel_delete_routine",
  ];
  for (const surface of [
    { initiator: "person", channelTask: false, personalTask: false, richUi: true }, { initiator: "person", channelTask: true },
    { initiator: "person", taskThread: true, personalTask: true, channelTask: false }, { initiator: "routine", channelTask: false },
    { initiator: "bot", channelTask: false }, { initiator: "person", messagingTurn: true, channelTask: false },
  ] as const) {
    const at = runTools({ ...options, ...surface, remote: true });
    const names = at.registry.map(({ name }) => name);
    expect(names.filter((name) => withheld.includes(name)), JSON.stringify(surface)).toEqual([]);
    for (const name of withheld) expect(at.instructions, name).not.toContain(name);
  }
});

test("OwnBot offers a remote agent every tool the agent kit allows by default", () => {
  const source = readFileSync(new URL("../../../agent-kit/src/ownbot_agent_kit/host_tools.py", import.meta.url), "utf8");
  const kit = [...source.matchAll(/"([a-z_]+)"/g)].map(([, name]) => name!);
  const options = { connectors: [], policy: allow, mode: "always_allow" as const, initiator: "person" as const, hasLease: true,
    base: createToolRegistry({ schedules: {} as never, semanticMemory: { db: {}, embedder: {} } as never }), remote: true, remoteData: new Set(["memory", "skills"] as const) };
  const offered = new Set([{ channelTask: false, richUi: true }, { channelTask: true }, { initiator: "routine" as const }]
    .flatMap((surface) => runTools({ ...options, ...surface }).registry.map(({ name }) => name)));
  expect(kit.length).toBeGreaterThan(20);
  expect(kit.filter((name) => !offered.has(name))).toEqual([]);
});

test("remote mailbox and group work tools follow the run origin and lease", () => {
  const options = { connectors: [], policy: allow, mode: "always_allow" as const, initiator: "person" as const, hasLease: true };
  const direct = runTools({ ...options, remote: true, channelTask: false });
  expect(direct.registry.map(({ name }) => name)).toContain(SEND_BOT_MESSAGE_TOOL);
  const group = runTools({ ...options, remote: true, channelTask: true });
  // Group work reaches other bots through channel_assign, not private messages.
  expect(group.registry.map(({ name }) => name).filter((name) => name.startsWith("channel_") || name === "list_agents")).toEqual([
    "channel_history", "channel_assign", "channel_result", "channel_reply", "channel_transfer", "channel_cancel",
    "channel_remember", "channel_forget_memory",
  ]);
  expect(runTools({ ...options, remote: true, hasLease: false }).registry.map(({ name }) => name)).not.toContain(SEND_BOT_MESSAGE_TOOL);
});

test.each([
  ["codex", "Call ownbot and ownbot_browser tools directly."],
  ["opencode", 'tools.ownbot.tool_call with the dotted id'],
  ["grok", "find ownbot__tool_search and ownbot__tool_call with search_tool"],
  ["claude", "Claude's ToolSearch does not list the OwnBot catalog."],
] as const)("%s gets guidance for its tool surface", (provider, guidance) => {
  const tools = [TOOL_SEARCH, TOOL_CALL, "browser_snapshot"].map((name) => ({ name }));
  const instructions = cliToolInstructions(provider, tools);
  expect(instructions).toContain("run tool_search");
  expect(instructions).toContain(guidance);
  expect(cliToolInstructions(provider, [])).toContain("Rich UI tools are unavailable");
  expect(cliToolInstructions(provider, [{ name: "browser_snapshot" }])).not.toContain("tool_call");
});

test("a CLI bot offered the person's computer is told which computer is whose", () => {
  expect(cliToolInstructions("codex", [{ name: "my_computer_find_files" }])).toContain(USER_COMPUTER_GUIDANCE);
  expect(cliToolInstructions("codex", [{ name: "browser_snapshot" }])).not.toContain("my_computer_");
});

test.each(ProviderIdSchema.options)("%s chooses visuals based on usefulness and format requests", (provider) => {
  const instructions = cliToolInstructions(provider, [{ name: UI_SHOW_TOOL }, { name: HTML_RENDER_TOOL }]);
  expect(instructions).toContain("Respect explicit format requests");
  expect(instructions).toContain("easier to compare, understand, or act on");
  expect(instructions).toContain("Use text for short facts");
  expect(instructions).toContain("Default to one main visual");
  expect(instructions).not.toContain("three or more");
});

test.each(ProviderIdSchema.options)("%s shows YouTube and Vimeo with a Video block, not inside a page", (provider) => {
  // A page runs in an opaque-origin sandbox: a nested YouTube player inherits it, sends no Referer and stays black.
  const advice = "YouTube and Vimeo players do not play inside html_render pages; show them with a ui_show Video block.";
  expect(cliToolInstructions(provider, [{ name: HTML_RENDER_TOOL }])).toContain(advice);
  expect(uiShowHelp.htmlRender.guidance).toContain(advice);
});

test.each(ProviderIdSchema.options)("%s prefers the catalog and gets a Markdown fallback without visual tools", (provider) => {
  const both = cliToolInstructions(provider, [{ name: UI_SHOW_TOOL }, { name: HTML_RENDER_TOOL }]);
  expect(both).toContain("Prefer ui_show catalog blocks");
  expect(both).toContain("Draw processes and architecture with a Flow block, never as Mermaid or ASCII art");
  expect(both).toContain("Reserve html_render for simulations, animations, custom interactions");
  expect(both).toContain("[[visual:<surfaceId>]]");
  expect(cliToolInstructions(provider, [{ name: UI_SHOW_TOOL }])).toContain("Use FollowUpChips for up to three optional follow-ups that fill an empty draft");
  const off = cliToolInstructions(provider, [{ name: "browser_snapshot" }]);
  expect(off).toContain("Use Markdown tables, lists, or numbered steps.");
  expect(off).not.toContain("Mermaid");
  expect(off).toContain("Do not build files, run Chromium, or write scripts to make a picture");
});

test.each(ProviderIdSchema.options)("%s gets discovery guidance when both catalog tools are offered", (provider) => {
  expect(cliToolInstructions(provider, [{ name: TOOL_SEARCH }, { name: TOOL_CALL }])).toContain("run tool_search");
  expect(cliToolInstructions(provider, [{ name: TOOL_SEARCH }])).not.toContain("tool_call");
});

describe("run tool context", () => {
  test("the catalog finds both namespaces and resolves a dotted id to its original tool", async () => {
    const desktop = entry("request_takeover", "deferred");
    const at = context([entry("get_current_time"), desktop]);
    for (const [query, id] of [["ownbot.get_current_time", "get_current_time"], ["ownbot_browser.request_takeover", "request_takeover"]]) {
      expect(await browse(at, TOOL_SEARCH, { query })).toMatchObject({ tools: [{ id }] });
    }
    const call = at.registry.find((tool) => tool.name === TOOL_CALL)!;
    expect(call.resolveCall!({ id: "ownbot_browser.request_takeover", arguments: {} })).toBe(desktop);
    expect(() => call.resolveCall!({ id: "ownbot.request_takeover", arguments: {} })).toThrow("unknown");
  });
  test("direct tools stay discoverable; deferred schemas and guidance are loaded together", async () => {
    const at = context([entry("direct"), entry("deferred", "deferred")]);
    expect([...at.offered]).toEqual(["direct", TOOL_SEARCH, TOOL_DESCRIBE, TOOL_CALL]);
    expect(at.instructions).toContain("Check the result");
    expect(at.instructions).not.toContain("Perform deferred");
    const description = await browse(at, TOOL_DESCRIBE, { id: "deferred" });
    expect(description).toMatchObject({ id: "deferred", inputSchema: { required: ["value"] }, guidance: ["Check the result before reporting success."] });
    expect(await browse(at, TOOL_SEARCH, { query: "deferred" })).toMatchObject({ tools: [{ id: "deferred", inputSchema: { required: ["value"] } }] });
    expect(at.registry.find((tool) => tool.name === TOOL_CALL)!.resolveCall!({ id: "direct", arguments: {} }).name).toBe("direct");
  });

  test("the connector threshold uses authorized tools; always-allow exposes tools no rule denies", () => {
    const connectors = Array.from({ length: 21 }, (_, i) => entry(`remote_${i}`));
    expect(context([], connectors.slice(0, 20)).offered.size).toBe(20);
    expect([...context([], connectors).offered]).toEqual([TOOL_SEARCH, TOOL_DESCRIBE, TOOL_CALL]);
    const denied = defaultPolicy({ personalRules: [{ id: "deny", effect: "deny", botId: null, label: "deny", match: {} }] });
    expect(runTools({ base: [entry("hidden")], connectors: [], policy: denied, initiator: "person" }).offered.size).toBe(0);
    expect(runTools({ base: [entry("hidden")], connectors: [], policy: denied, initiator: "person", mode: "always_allow" }).offered.size).toBe(0);
    const at = runTools({ base: [entry("hidden", "deferred")], connectors: [], policy: defaultPolicy(), initiator: "person", mode: "always_allow" });
    expect([...at.offered]).toEqual([TOOL_SEARCH, TOOL_DESCRIBE, TOOL_CALL]);
    expect(at.registry.find((tool) => tool.name === TOOL_CALL)!.resolveCall!({ id: "hidden", arguments: {} }).name).toBe("hidden");
  });

  test("a run whose connector tools are only in the catalog names the connected apps it may use", () => {
    const connectors = [entry("composio__gmail__GMAIL_GET_LABEL"), entry("composio__gmail__GMAIL_LIST_LABELS"), entry("mcp__notes__list"), entry("mcp__secret__read")];
    const policy = defaultPolicy({ personalRules: [
      { id: "deny", effect: "deny", botId: null, label: "deny", match: { tools: ["mcp__secret__read"] } },
      { id: "allow", effect: "allow", botId: null, label: "allow", match: {} },
    ] });
    const options = { base: [entry("first")], connectors, policy, initiator: "person" as const };
    expect(runTools({ ...options, remote: true }).instructions).toContain("Connected apps: gmail, notes. Their tools are found only with tool_search.");
    expect(runTools(options).instructions).not.toContain("Connected apps");
    expect(runTools({ ...options, connectors: [], remote: true }).instructions).not.toContain("Connected apps");
  });

  test("routine restrictions survive always-allow and discovery cannot invoke itself", () => {
    const at = runTools({ base: [entry("schedule_create", "deferred"), entry("schedule_update", "deferred"), entry("schedule_list", "deferred")], connectors: [], policy: defaultPolicy(), initiator: "routine", mode: "always_allow" });
    const call = at.registry.find((tool) => tool.name === TOOL_CALL)!;
    for (const id of ["schedule_update", TOOL_SEARCH, TOOL_DESCRIBE, TOOL_CALL]) expect(() => call.resolveCall!({ id, arguments: {} })).toThrow("unknown");
    expect(at.registry.some((tool) => tool.name === "schedule_create")).toBe(true);
  });

  test("multiple large matches return complete schemas within the result budget", async () => {
    const tools = ["one", "two", "three"].map((name) => ({ ...entry(`large_${name}`, "deferred"), description: "large one two three", jsonSchema: { type: "object", description: "x".repeat(40_000) } }));
    const result = await browse(context(tools), TOOL_SEARCH, { query: "large one two three" }) as { tools: Array<{ inputSchema?: unknown }> };
    expect(result.tools).toHaveLength(3);
    expect(result.tools.filter((tool) => tool.inputSchema)).toHaveLength(1);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(TOOL_RESULT_MAX_BYTES);
  });

  test("a run owns its registry snapshot and rejects duplicate or reserved definitions", () => {
    const base = [entry("first")];
    const at = context(base);
    base.push(entry("later"));
    expect(at.registry.map((tool) => tool.name)).toEqual(["first"]);
    expect(Object.isFrozen(at.registry)).toBe(true);
    expect(() => context([entry("same"), entry("same")])).toThrow("duplicate");
    expect(() => context([entry(TOOL_CALL)])).toThrow("reserved");
  });
});

test("a run that can use the browser learns that other conversations share it", () => {
  const base = createToolRegistry({ sandbox: { providerKind: "docker" } as never });
  for (const cli of [false, true]) {
    const { instructions, offered } = runTools({ base, connectors: [], policy: defaultPolicy(), initiator: "person", hasLease: true, cli });
    expect([...offered]).toContain("browser_navigate");
    expect(instructions.split("Only one conversation uses it at a time.")).toHaveLength(2);
    expect(instructions).toContain("If a tool returns in_use");
    expect(instructions).toContain("Do not sign out unless asked");
  }
});

const taskExcludedTools = [
  "schedule_create", "schedule_update", "schedule_list", "schedule_cancel", "await_event", "list_waits", "close_wait",
  "task_create", "rename_thread", "create_channel", "update_channel", "ui_show", "ui_update", "ui_close", "html_render",
];

test.each([
  [{ initiator: "person", channelTask: false }, ["task_create", "history_read", "send_message", "ui_show"], ["channel_history", "report_outcome"]],
  [{ initiator: "routine", channelTask: false }, ["task_create", "report_outcome", "schedule_list"], ["schedule_update", "channel_history"]],
  [{ initiator: "person", channelTask: true }, ["channel_history"], ["history_read", "send_message", "ui_show", "report_outcome", "task_create", "rename_thread"]],
  [{ initiator: "person", channelTask: false, messagingTurn: true }, ["rename_thread", "schedule_list"], ["history_read", "task_create", "ui_show", "attach_files"]],
] as const)("preserves fixed tool eligibility outside personal tasks (%j)", (surface, included, excluded) => {
  const at = runTools({ base: createToolRegistry({ schedules: {} as never }), connectors: [], policy: allow,
    cli: true, richUi: true, hasLease: true, personalTask: false, ...surface });
  const names = at.registry.map(({ name }) => name);
  expect(names).toEqual(expect.arrayContaining([...included]));
  for (const name of excluded) expect(names).not.toContain(name);
});

test("every fixed definition declares its surfaces", () => {
  const base = createToolRegistry({
    schedules: {} as never, sandbox: { providerKind: "docker" } as never, secretsKey: "fixture",
    attachments: { store: {}, sandbox: {} } as never, semanticMemory: { db: {}, embedder: {} } as never,
  });
  const at = runTools({ base, connectors: [], policy: allow, initiator: "routine", cli: true, hasLease: true, richUi: true });
  for (const tool of [...base, ...at.registry.filter(({ name }) => taskExcludedTools.includes(name))]) {
    expect(tool.surfaces?.length, tool.name).toBeGreaterThan(0);
  }
});

test.each([{}, { cli: true }])("removes task-ineligible tools from the registry and guidance (%j)", async (runtime) => {
  const base = createToolRegistry({ schedules: {} as never });
  for (const initiator of ["person", "bot", "routine"] as const) {
    for (const personalTask of [true, false]) {
      const at = runTools({ ...runtime, base, connectors: [entry("fixture_connector", "deferred")], policy: allow, initiator,
        channelTask: false, taskThread: true, personalTask, richUi: true, hasLease: true });
      const names = at.registry.map(({ name }) => name);
      for (const name of taskExcludedTools) {
        expect(names).not.toContain(name);
        expect(at.instructions).not.toContain(name);
      }
      expect(names).toEqual(expect.arrayContaining(["list_agents", "send_message", "interrupt_agent", "list_channels", "send_to_channel", "fixture_connector"]));
      expect(names.includes("task_update")).toBe(personalTask);
      expect(names.includes("task_continue")).toBe(personalTask);
      const { tools } = await browse(at, TOOL_SEARCH, { query: "task_create" }) as { tools: Array<{ id: string }> };
      expect(tools.map(({ id }) => id)).not.toContain("task_create");
    }
  }
});

test("only a remote agent is given read_skill directly, where its data allows skills", () => {
  const options = { connectors: [], policy: allow, mode: "always_allow" as const, initiator: "person" as const };
  const skills = new Set(["skills"] as const);
  expect([...runTools({ ...options, remote: true, remoteData: skills }).offered]).toContain("read_skill");
  expect([...runTools({ ...options, remote: true, remoteData: new Set() }).offered]).not.toContain("read_skill");
  expect([...runTools({ ...options, cli: true }).offered]).not.toContain("read_skill");
});

test.each(["api", "cli", "remote"])("%s keeps eligible deferred tools callable through discovery", async (runtime) => {
  const remote = runtime === "remote";
  const options = {
    cli: runtime === "cli", remote, remoteData: new Set(["memory"] as const),
    connectors: [], policy: allow, initiator: "person" as const, hasLease: true,
  };
  const at = runTools({ ...options, channelTask: false });
  expect([...at.offered].sort()).toEqual([
    "get_current_time", "read_tool_result", "remember", "search_memories", TOOL_SEARCH, TOOL_DESCRIBE, TOOL_CALL,
    ...(remote ? [] : ["rename_thread"]),
    ...(runtime === "api" ? [] : ["ask_user", "ask_ui"]),
  ].sort());
  const call = at.registry.find(({ name }) => name === TOOL_CALL)!;
  for (const id of [
    "forget_memory", "list_agents", SEND_BOT_MESSAGE_TOOL, "list_channels", "send_to_channel",
    ...(remote ? [] : ["task_create", "task_update", "task_continue", "create_skill", "update_skill",
      "interrupt_agent", "create_channel", "update_channel"]),
  ]) {
    expect(await browse(at, TOOL_SEARCH, { query: id, limit: 1 })).toMatchObject({ tools: [{ id }] });
    expect(call.resolveCall!({ id, arguments: {} }).name).toBe(id);
  }
  const group = runTools({ ...options, channelTask: true });
  expect([...group.offered]).toEqual(expect.arrayContaining(["channel_history", "channel_assign", "channel_reply"]));
});

test("a computer grant exposes six direct tools and indexes all actions together", async () => {
  const base = createToolRegistry({ attachments: { store: {}, sandbox: {} } as never });
  const at = runTools({ base, connectors: [], policy: allow, initiator: "person", hasLease: true,
    channelTask: false, userComputer: { id: "computer", gateway: {} as never } });
  expect([...at.offered].filter((name) => name.startsWith("my_computer_")).sort()).toEqual([
    "my_computer_list_files", "my_computer_read_file", "my_computer_run_command", "my_computer_screenshot", "my_computer_ui_tree", "my_computer_windows",
  ]);
  expect(await browse(at, TOOL_SEARCH, { group: "computer" })).toEqual({
    group: "computer", names: [...USER_COMPUTER_TOOLS].sort(),
  });
  expect(at.instructions).toContain('tool_search using group "computer"');
});

test("the catalog groups built-ins by area and retains a fallback group", async () => {
  const at = context([...createToolRegistry(), entry("unclassified")]);
  const description = at.registry.find(({ name }) => name === TOOL_SEARCH)!.description;
  expect(description).toContain("tasks:\n  task_continue, task_create, task_update");
  expect(description).toContain("memory:\n  forget_memory, remember, search_memories");
  expect(description).toContain("builtin:\n  unclassified");
  expect(await browse(at, TOOL_SEARCH, { group: "tasks" })).toEqual({
    group: "tasks", names: ["task_continue", "task_create", "task_update"],
  });
});

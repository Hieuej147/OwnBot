import { expect, test, vi } from "vitest";
import { z } from "zod";
import { createCatalogTools } from "./catalog.ts";

type Tool = Parameters<typeof createCatalogTools>[0][number];
type BrowseName = "tool_search" | "tool_describe";

const schema = { type: "object", properties: { value: { type: "string" } }, required: ["value"] };
const instructions = ["Check the result.", "Report its status."];
const permit = {} as Parameters<Tool["execute"]>[1];

function tool(name: string, fields: Partial<Tool> = {}): Tool {
  return {
    name,
    description: `Details for ${name}.`,
    inputSchema: z.object({ value: z.string() }).strict(),
    jsonSchema: schema,
    intent: "read",
    recordsEffect: false,
    describe: vi.fn(() => ({})),
    execute: vi.fn(async () => "target ran"),
    ...fields,
  };
}

function connector(group: string, remoteName: string, fields: Partial<Tool> = {}): Tool {
  return tool(`mcp__${group}__${remoteName}`, {
    connector: { provider: "mcp", group, remoteName, shortensNames: false, policyScope: {} },
    ...fields,
  });
}

function browseTool(registry: readonly Tool[], name: BrowseName): Tool {
  return createCatalogTools(registry).browse.find((entry) => entry.name === name)!;
}

function invoke(entry: Tool, args: unknown, redeem = vi.fn()) {
  const context: Parameters<Tool["execute"]>[2] = {
    db: {} as Parameters<Tool["execute"]>[2]["db"],
    userId: "user",
    botId: "bot",
    threadId: "thread",
    runId: "run",
    toolCallId: "call",
    initiator: "person",
    signal: new AbortController().signal,
    now: () => new Date(),
    redeem,
  };
  return entry.execute(entry.inputSchema.parse(args), permit, context);
}

function search(registry: readonly Tool[], args: unknown = {}) {
  return invoke(browseTool(registry, "tool_search"), args);
}

function describeTool(registry: readonly Tool[], id: string) {
  return invoke(browseTool(registry, "tool_describe"), { id });
}

function hit(entry: Tool) {
  return { id: entry.name, description: entry.description, readOnly: entry.intent === "read" };
}

function resolve(registry: readonly Tool[], id: string, args: Record<string, unknown> = {}) {
  return createCatalogTools(registry).execute.resolveCall!({ id, arguments: args });
}

test("E01 offers two read tools and a call resolver, even for an empty registry", () => {
  const { browse, execute } = createCatalogTools([]);
  expect(browse).toMatchObject([
    { name: "tool_search", intent: "read", recordsEffect: false },
    { name: "tool_describe", intent: "read", recordsEffect: false },
  ]);
  expect(execute).toMatchObject({ name: "tool_call", resolveCall: expect.any(Function) });
});

test("E02 discovery redeems the permit and only reads catalog metadata", async () => {
  const direct = tool("read_notes", { exposure: "direct" });
  const deferred = tool("write_notes", { exposure: "deferred" });
  const registry = [direct, deferred];
  const redeem = vi.fn();
  expect(await invoke(browseTool(registry, "tool_search"), { query: "notes" }, redeem)).toMatchObject({
    tools: [hit(direct), hit(deferred)],
  });
  expect(redeem).toHaveBeenCalledExactlyOnceWith(permit);
  redeem.mockClear();
  expect(await invoke(browseTool(registry, "tool_describe"), { id: deferred.name }, redeem)).toEqual({
    ...hit(deferred), inputSchema: schema,
  });
  expect(redeem).toHaveBeenCalledExactlyOnceWith(permit);
  const refused = new Error("permit refused");
  redeem.mockImplementation(() => { throw refused; });
  await expect(invoke(browseTool(registry, "tool_search"), {}, redeem)).rejects.toBe(refused);
  await expect(invoke(browseTool(registry, "tool_describe"), { id: direct.name }, redeem)).rejects.toBe(refused);
  for (const target of registry) {
    expect(target.execute).not.toHaveBeenCalled();
    expect(target.describe).not.toHaveBeenCalled();
  }
});

test("E03 search accepts its validation boundaries and rejects malformed requests", async () => {
  const browse = browseTool([], "tool_search");
  expect(await invoke(browse, { query: "q".repeat(200), group: "g".repeat(64), limit: 10 })).toEqual({ tools: [] });
  for (const args of [
    { query: "q".repeat(201) }, { query: " ".repeat(201) }, { query: 1 },
    { group: "g".repeat(65) }, { group: null },
    { limit: 0 }, { limit: 11 }, { limit: 1.5 }, { limit: "1" }, { extra: true }, [],
  ]) {
    expect(browse.inputSchema.safeParse(args).success, JSON.stringify(args)).toBe(false);
  }
});

test("E04 search accepts qualified built-in and browser names and returns canonical IDs", async () => {
  const clock = tool("get_current_time");
  const desktop = tool("request_takeover");
  const computer = tool("computer_observe");
  for (const [query, target] of [
    ["  ownbot.get_current_time  ", clock],
    ["ownbot_browser.request_takeover", desktop],
    ["ownbot_browser.computer_observe", computer],
  ] as const) {
    expect(await search([clock, desktop, computer], { query })).toEqual({
      tools: [{ ...hit(target), inputSchema: schema }],
    });
  }
});

test("E05 a small name index lists full IDs in group and name order", async () => {
  const registry = [connector("ops", "ping"), connector("docs", "write"), tool("clock"), connector("docs", "read")];
  const index = [
    { group: "builtin", names: ["clock"] },
    { group: "docs", names: ["mcp__docs__read", "mcp__docs__write"] },
    { group: "ops", names: ["mcp__ops__ping"] },
  ];
  expect(await search(registry)).toEqual({ index });
  expect(await search([...registry].reverse(), { query: "   ", group: " ", limit: 1 })).toEqual({ index });
});

test("E06 group-only browse expands the exact source and reports unknown groups", async () => {
  const registry = [connector("docs", "write"), connector("docs", "read"), tool("clock")];
  expect(await search(registry, { group: " docs ", limit: 1 })).toEqual({
    group: "docs", names: ["mcp__docs__read", "mcp__docs__write"],
  });
  expect(await search(registry, { group: "Docs" })).toEqual({ group: "Docs", names: [], error: "Unknown or empty group" });
});

test("E07 an empty registry has an empty index and no search hits", async () => {
  expect(await search([])).toEqual({ index: [] });
  expect(await search([], { query: "ping" })).toEqual({ tools: [] });
});

test("E08 the name count budget allows 200 short IDs and summarizes 201", async () => {
  const registry = Array.from({ length: 201 }, (_, index) => tool(`t${String(index).padStart(3, "0")}`));
  expect(await search(registry.slice(0, 200))).toEqual({
    index: [{ group: "builtin", names: registry.slice(0, 200).map(({ name }) => name) }],
  });
  expect(await search(registry)).toEqual({ groups: [{ group: "builtin", count: 201 }], hint: expect.stringMatching(/group/i) });
  expect(await search(registry, { group: "builtin" })).toEqual({ group: "builtin", count: 201, hint: expect.stringMatching(/query/i) });
});

test("E09 the name index budget counts UTF-8 bytes", async () => {
  const registry = Array.from({ length: 12 }, (_, index) => tool(`${"紙".repeat(70)}${index}`));
  expect(await search(registry)).toEqual({ groups: [{ group: "builtin", count: 12 }], hint: expect.any(String) });
  expect(await search(registry, { group: "builtin" })).toEqual({ group: "builtin", count: 12, hint: expect.any(String) });

  const shortNames = Array.from({ length: 16 }, (_, index) => tool(`${"a".repeat(117)}${String(index).padStart(2, "0")}`));
  const atBoundary = [...shortNames, tool("b".repeat(101))];
  const overBoundary = [...shortNames, tool("b".repeat(102))];
  expect(await search(atBoundary)).toEqual({ index: [{ group: "builtin", names: atBoundary.map(({ name }) => name) }] });
  expect(await search(overBoundary)).toEqual({ groups: [{ group: "builtin", count: 17 }], hint: expect.any(String) });
});

test("E10 model-facing descriptions explain browse, schema loading, and calling", () => {
  const registry = [tool("clock"), connector("ops", "ping")];
  const { browse: [find, load], execute } = createCatalogTools(registry);
  expect(find!.description).toContain("Empty query lists ids by source. Pass group to expand one source.");
  for (const text of ["clock", "mcp__ops__ping", "Strong matches", "schemas", "guidance", "tool_describe", "tool_call"]) {
    expect(find!.description).toContain(text);
  }
  expect(load!.description).toMatch(/guidance/i);
  expect(load!.description).toMatch(/schema/i);
  expect(execute.description).toMatch(/full id/i);
  expect(execute.description).toMatch(/arguments/i);
  expect(execute.description).toContain('{"id":"remember","arguments":{"text":"..."}}');
});

test("E11 an oversized search description still advertises a small source", () => {
  const docs = Array.from({ length: 201 }, (_, index) => connector("docs", `item_${index}`));
  const description = browseTool([...docs, connector("mail", "inbox")], "tool_search").description;
  expect(description).toContain("docs (201)");
  expect(description).toContain("mail (1)");
  expect(description).toContain("mcp__mail__inbox");
  expect(description).not.toContain("mcp__docs__item_0");
});

test("E12 a scoped search returns canonical IDs, read-only flags, and short descriptions", async () => {
  const read = connector("docs", "inspect", { description: `Needs records ${"x".repeat(600)}` });
  const write = connector("docs", "update", { intent: "write", description: "Needs records." });
  const fetch = connector("docs", "fetch", { intent: "fetch", description: "Needs records." });
  const other = connector("ops", "ping", { description: "Needs records." });
  expect(await search([write, other, read, fetch], { query: "records", group: " docs " })).toEqual({
    tools: [hit(fetch), { ...hit(read), description: read.description.slice(0, 500) }, hit(write)],
  });
  expect(await search([read], { query: "records", group: "absent" })).toEqual({ tools: [] });
});

test("E13 irrelevant and incomplete capability queries produce no hits", async () => {
  const registry = [connector("docs", "read_file")];
  for (const query of ["absent", "read submarine", "...", "my the a an"]) {
    expect(await search(registry, { query })).toEqual({ tools: [] });
  }
});

test("E14 capability search handles short ordinary words, prefixes, and non-ASCII text", async () => {
  const entry = connector("code", "list_repositories", { description: "Tìm repositories." });
  expect(await search([entry], { query: "list my repos" })).toEqual({ tools: [hit(entry)] });
  expect(await search([entry], { query: "TÌM" })).toEqual({ tools: [hit(entry)] });
  expect(await search([entry], { query: "code repositories" })).toEqual({ tools: [hit(entry)] });
  expect(await search([entry], { query: "code" })).toEqual({ tools: [hit(entry)] });
  expect(await search([entry], { query: "re" })).toEqual({ tools: [] });
});

test("E15 camel-case and delimited names can both appear in capability results", async () => {
  const dashed = connector("docs", "create-issue");
  const camel = connector("docs", "createIssue");
  expect(await search([camel, dashed], { query: "CREATE issue" })).toMatchObject({ tools: [hit(dashed), hit(camel)] });
});

test("E16 exact names rank ahead of prefixes, interior names, and description-only matches", async () => {
  const exact = connector("docs", "search");
  const prefix = connector("docs", "search_files");
  const interior = connector("docs", "a_search");
  const description = connector("docs", "lookup", { description: "Search by title." });
  expect(await search([description, interior, prefix, exact], { query: "search" })).toEqual({
    tools: [{ ...hit(exact), inputSchema: schema }, hit(prefix), hit(interior), hit(description)],
  });
});

test("E17 equally relevant hits are ordered by full ID regardless of registry order", async () => {
  const a = connector("docs", "search_a");
  const z = connector("docs", "search_z");
  for (const registry of [[a, z], [z, a]]) {
    expect(await search(registry, { query: "search" })).toEqual({ tools: [hit(a), hit(z)] });
  }
});

test("E18 search defaults to ten hits and honors a smaller limit", async () => {
  const registry = Array.from({ length: 12 }, (_, index) => tool(`item_${String(index).padStart(2, "0")}`, { description: "Matches needle." }));
  expect(await search(registry, { query: "needle" })).toEqual({ tools: registry.slice(0, 10).map(hit) });
  expect(await search(registry, { query: "needle", limit: 2 })).toEqual({ tools: registry.slice(0, 2).map(hit) });
  expect(await search(registry, { query: "needle", limit: 1 })).toEqual({ tools: [hit(registry[0]!)] });
});

test("E19 exact full and short names are strong even when their spellings differ", async () => {
  const target = connector("docs", "fetch_page", { name: "mcp__docs__lookup", guidance: instructions });
  for (const query of ["  MCP__DOCS__LOOKUP  ", "  FETCH_PAGE  "]) {
    expect(await search([target], { query })).toEqual({
      tools: [{ ...hit(target), inputSchema: schema }], guidance: instructions,
    });
  }
});

test("E20 whole name words in any order can be strong and prefixes alone are weak", async () => {
  const target = connector("docs", "lire_résumé", { description: "Quick access.", guidance: instructions });
  expect(await search([target], { query: "RÉSUMÉ, quick LIRE lire!" })).toEqual({
    tools: [{ ...hit(target), inputSchema: schema }], guidance: instructions,
  });
  expect(await search([target], { query: "lire rés" })).toEqual({ tools: [hit(target)] });
  expect(await search([target], { query: "quick access" })).toEqual({ tools: [hit(target)] });
});

test("E21 four small strong matches keep every hit but enrich only three", async () => {
  const registry = ["amber", "blue", "gold", "jade"].map((name) => tool(`open_${name}`, {
    description: "Open amber blue gold jade.",
    guidance: [`Check ${name}.`],
  }));
  const result = await search(registry, { query: "open amber blue gold jade" }) as {
    tools: Array<ReturnType<typeof hit> & { inputSchema?: unknown }>;
    guidance: string[];
  };
  expect(result.tools).toMatchObject(registry.map(hit));
  const enriched = result.tools.filter((entry) => Object.hasOwn(entry, "inputSchema"));
  expect(enriched).toHaveLength(3);
  for (const entry of enriched) expect(entry.inputSchema).toEqual(schema);
  expect([...result.guidance].sort()).toEqual(enriched.map(({ id }) => registry.find(({ name }) => name === id)!.guidance![0]!).sort());
});

test("E22 large schemas remain whole and the search response fits in 64 KiB", async () => {
  const largeSchema = { type: "object", description: "紙".repeat(13_000) };
  const registry = ["blue", "gold", "jade"].map((name) => tool(`open_${name}`, {
    description: "Open blue gold jade.", jsonSchema: largeSchema,
  }));
  const result = await search(registry, { query: "open blue gold jade" }) as {
    tools: Array<ReturnType<typeof hit> & { inputSchema?: unknown }>;
  };
  expect(result.tools).toMatchObject(registry.map(hit));
  const enriched = result.tools.filter((entry) => Object.hasOwn(entry, "inputSchema"));
  expect(enriched).toHaveLength(1);
  expect(enriched[0]!.inputSchema).toEqual(largeSchema);
  expect(Buffer.byteLength(JSON.stringify(result), "utf8")).toBeLessThanOrEqual(65_536);
  expect(result).not.toHaveProperty("guidance");
  const plain = result.tools.find((entry) => !Object.hasOwn(entry, "inputSchema"))!;
  expect(await describeTool(registry, plain.id)).toEqual({ ...plain, inputSchema: largeSchema });
});

test("E23 guidance counts against the response budget and stays with its schema", async () => {
  const target = tool("open_notes", { guidance: ["紙".repeat(22_000)] });
  expect(await search([target], { query: "open_notes" })).toEqual({ tools: [hit(target)] });
});

test("E24 search deduplicates exact guidance text across enriched tools only", async () => {
  const one = tool("open_blue", { description: "Open blue gold.", guidance: ["Check.", "Check again.", "Check."] });
  const two = tool("open_gold", { description: "Open blue gold.", guidance: ["Check.", "check."] });
  const weak = tool("lookup", { description: "Open blue gold.", guidance: ["Extra guidance."] });
  const result = await search([two, weak, one], { query: "open blue gold" }) as { tools: unknown[]; guidance: string[] };
  expect(result.tools).toEqual([{ ...hit(one), inputSchema: schema }, { ...hit(two), inputSchema: schema }, hit(weak)]);
  expect([...result.guidance].sort()).toEqual(["Check again.", "Check.", "check."].sort());
});

test("E25 a built-in without a supplied JSON Schema exposes its parameters", async () => {
  const { jsonSchema: _unused, ...target } = tool("edit_notes");
  const inputSchema = { type: "object", properties: { value: { type: "string" } }, required: ["value"] };
  expect(await describeTool([target], target.name)).toMatchObject({ ...hit(target), inputSchema });
  expect(await search([target], { query: target.name })).toMatchObject({
    tools: [{ ...hit(target), inputSchema }],
  });
});

test("E26 describe returns full metadata by full ID or unique short name", async () => {
  const target = connector("docs", "inspect", {
    intent: "write", description: "x".repeat(600), guidance: ["First.", "Next.", "First."],
  });
  for (const id of [target.name, "inspect"]) {
    expect(await describeTool([target], id)).toEqual({
      ...hit(target), inputSchema: schema, guidance: ["First.", "Next."],
    });
  }
});

test("E27 describe prefers a full ID and refuses ambiguous or unknown names", async () => {
  const a = connector("docs", "inspect");
  const b = connector("ops", "inspect");
  const exact = tool("inspect", { description: "Local tool." });
  expect(await describeTool([a, b], b.name)).toEqual({ ...hit(b), inputSchema: schema });
  expect(await describeTool([a, b, exact], "inspect")).toEqual({ ...hit(exact), inputSchema: schema });
  for (const id of ["inspect", "absent", "MCP__DOCS__INSPECT", " inspect "]) {
    await expect(describeTool([a, b], id)).rejects.toMatchObject({ name: "ToolCallError", code: "unknown_tool" });
  }
});

test("E28 search distinguishes matching short names by full ID", async () => {
  const a = connector("docs", "inspect");
  const b = connector("ops", "inspect");
  expect(await search([b, a], { query: "inspect" })).toEqual({
    tools: [{ ...hit(a), inputSchema: schema }, { ...hit(b), inputSchema: schema }],
  });
});

test("E29 describe and call accept namespace qualification and the maximum canonical ID length", async () => {
  const target = tool(`browser_${"x".repeat(120)}`);
  const desktop = tool("request_takeover");
  const clock = tool("clock");
  const id = `ownbot_browser.${target.name}`;
  expect(await describeTool([target], target.name)).toEqual({ ...hit(target), inputSchema: schema });
  expect(await describeTool([target], id)).toEqual({ ...hit(target), inputSchema: schema });
  expect(resolve([target], id)).toBe(target);
  expect(await describeTool([clock], "ownbot.clock")).toEqual({ ...hit(clock), inputSchema: schema });
  await expect(describeTool([desktop], "ownbot.request_takeover")).rejects.toMatchObject({ code: "unknown_tool" });
  expect(() => resolve([desktop], "ownbot.request_takeover")).toThrow(expect.objectContaining({ code: "unknown_tool" }));
});

test("E30 describe and call validate strict envelopes and ID lengths", () => {
  const load = browseTool([], "tool_describe");
  const run = createCatalogTools([]).execute;
  for (const id of [undefined, "", 1, "x".repeat(129), `ownbot_browser.${"x".repeat(129)}`]) {
    expect(load.inputSchema.safeParse({ id }).success).toBe(false);
    expect(run.inputSchema.safeParse({ id, arguments: {} }).success).toBe(false);
  }
  expect(load.inputSchema.safeParse({ id: "clock", extra: true }).success).toBe(false);
  for (const args of [
    { id: "clock" }, { id: "clock", arguments: [] }, { id: "clock", arguments: null },
    { id: "clock", arguments: {}, extra: true },
  ]) {
    expect(run.inputSchema.safeParse(args).success).toBe(false);
  }
});

test("E31 call resolves the original tool without executing it or validating target parameters", () => {
  const target = connector("docs", "inspect");
  const clock = tool("clock");
  expect(resolve([target], target.name, { value: 42, extra: ["nested"] })).toBe(target);
  expect(resolve([clock], "ownbot.clock")).toBe(clock);
  expect(target.execute).not.toHaveBeenCalled();
  expect(clock.execute).not.toHaveBeenCalled();
});

test("E32 call refuses short names, wrong case, outside IDs, and the catalog's own tools", () => {
  const target = connector("docs", "inspect");
  for (const id of ["inspect", "MCP__DOCS__INSPECT", "absent", "tool_search", "tool_describe", "tool_call"]) {
    expect(() => resolve([target], id)).toThrow(expect.objectContaining({ name: "ToolCallError", code: "unknown_tool" }));
  }
});

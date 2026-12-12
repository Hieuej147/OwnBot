import { expect, test, vi } from "vitest";
import { z } from "zod";
import { TOOL_RESULT_MAX_BYTES } from "@ownbot/contracts";
import { createCatalogTools } from "./catalog.ts";

// Cases outside the specification's worked examples, written without the implementation in view.

type Tool = Parameters<typeof createCatalogTools>[0][number];

const schema = { type: "object", properties: { value: { type: "string" } }, required: ["value"] };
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

function invoke(entry: Tool, args: unknown) {
  const context: Parameters<Tool["execute"]>[2] = {
    db: {} as Parameters<Tool["execute"]>[2]["db"],
    userId: "user", botId: "bot", threadId: "thread", runId: "run", toolCallId: "call",
    initiator: "person", signal: new AbortController().signal, now: () => new Date(), redeem: vi.fn(),
  };
  return entry.execute(entry.inputSchema.parse(args), permit, context);
}

type Hit = { id: string; description: string; readOnly: boolean; inputSchema?: unknown };
type Hits = { tools: Hit[]; guidance?: string[] };

async function search(registry: readonly Tool[], args: Record<string, unknown>): Promise<Hits> {
  return await invoke(createCatalogTools(registry).browse[0]!, args) as Hits;
}

async function describeTool(registry: readonly Tool[], id: string) {
  return await invoke(createCatalogTools(registry).browse[1]!, { id }) as Hit & { guidance?: string[] };
}

function ids(result: Hits) {
  return result.tools.map((hit) => hit.id);
}

function shuffled<T>(items: readonly T[], seed: number): T[] {
  const out = [...items];
  let state = seed;
  for (let index = out.length - 1; index > 0; index--) {
    state = (state * 1103515245 + 12345) % 2147483648;
    const other = state % (index + 1);
    [out[index], out[other]] = [out[other]!, out[index]!];
  }
  return out;
}

function largeRegistry(): Tool[] {
  const tools: Tool[] = [];
  for (let group = 0; group < 50; group++) {
    for (let item = 0; item < 100; item++) {
      tools.push(connector(`src${String(group).padStart(2, "0")}`, `action_${item}_item`, {
        description: `Performs action ${item} on records of source ${group}.`,
      }));
    }
  }
  tools.push(connector("src07", "ping_status", { description: "Checks the health of the service." }));
  return tools;
}

test("a 5,000-tool catalog stays bounded, fast and ranked", async () => {
  const registry = largeRegistry();
  const started = performance.now();
  const catalog = createCatalogTools(registry);
  const hits = await invoke(catalog.browse[0]!, { query: "ping status" }) as Hits;
  const broad = await invoke(catalog.browse[0]!, { query: "records" }) as Hits;
  const elapsed = performance.now() - started;

  expect(ids(hits)[0]).toBe("mcp__src07__ping_status");
  expect(hits.tools[0]!.inputSchema).toEqual(schema);
  expect(broad.tools).toHaveLength(10);
  expect(Buffer.byteLength(JSON.stringify(broad), "utf8")).toBeLessThanOrEqual(TOOL_RESULT_MAX_BYTES);
  expect(elapsed).toBeLessThan(1500);

  const listing = await invoke(catalog.browse[0]!, {}) as { groups: { group: string; count: number }[] };
  expect(listing.groups).toHaveLength(50);
  expect(listing.groups.find((entry) => entry.group === "src07")?.count).toBe(101);
  expect(Buffer.byteLength(catalog.browse[0]!.description, "utf8")).toBeLessThan(4096);
});

test("results do not depend on registry order", async () => {
  const registry = [
    tool("read_notes"), tool("read_note_titles"), tool("notes_reader"),
    connector("docs", "read_notes"), connector("archive", "read_notes"), tool("clock"),
  ];
  const expected = await search(registry, { query: "read notes" });
  for (const seed of [1, 7, 42, 99]) {
    expect(await search(shuffled(registry, seed), { query: "read notes" })).toEqual(expected);
  }
});

test("non-ASCII words match case-insensitively in descriptions", async () => {
  const registry = [
    tool("forecast", { description: "Xem THỜI TIẾT hôm nay ở Hà Nội." }),
    tool("clock", { description: "Giờ hiện tại." }),
  ];
  expect(ids(await search(registry, { query: "thời tiết" }))).toEqual(["forecast"]);
  expect(ids(await search(registry, { query: "Thời Tiết" }))).toEqual(["forecast"]);
});

test("camel-case names split into words", async () => {
  const registry = [tool("getWeatherReport"), tool("getWeatherAlerts"), tool("sendReport")];
  expect(ids(await search(registry, { query: "weather report" }))).toEqual(["getWeatherReport"]);
});

test("three-character prefixes match but shorter ones do not", async () => {
  const registry = [tool("weather_today")];
  expect(ids(await search(registry, { query: "wea" }))).toEqual(["weather_today"]);
  expect(ids(await search(registry, { query: "we" }))).toEqual([]);
});

test("a phrase made only of optional words finds nothing", async () => {
  const registry = [tool("the_tool"), tool("my_notes")];
  expect(ids(await search(registry, { query: "the my a an" }))).toEqual([]);
});

test("a query term can match the source name", async () => {
  const registry = [connector("calendar", "list"), connector("mail", "list")];
  expect(ids(await search(registry, { query: "calendar list" }))).toEqual(["mcp__calendar__list"]);
});

test("a smaller limit keeps the highest-ranked hits in order", async () => {
  const registry = ["alpha", "beta", "gamma", "delta", "epsilon"].map((word) => tool(`sync_${word}`));
  const all = ids(await search(registry, { query: "sync" }));
  expect(ids(await search(registry, { query: "sync", limit: 3 }))).toEqual(all.slice(0, 3));
});

test("huge descriptions are truncated and the response stays within budget", async () => {
  const registry = Array.from({ length: 10 }, (_, index) => tool(`bulk_${index}`, {
    description: `bulk ${"x".repeat(100_000)}`,
  }));
  const result = await search(registry, { query: "bulk" });
  expect(result.tools).toHaveLength(10);
  for (const hit of result.tools) expect(hit.description.length).toBeLessThanOrEqual(500);
  expect(Buffer.byteLength(JSON.stringify(result), "utf8")).toBeLessThanOrEqual(TOOL_RESULT_MAX_BYTES);
});

test("a schema too large for the budget is withheld but still describable", async () => {
  const big = { type: "object", description: "y".repeat(70_000), properties: {} };
  const registry = [tool("giant_form", { jsonSchema: big })];
  const result = await search(registry, { query: "giant_form" });
  expect(result.tools).toEqual([{ id: "giant_form", description: "Details for giant_form.", readOnly: true }]);
  expect((await describeTool(registry, "giant_form")).inputSchema).toEqual(big);
});

test("guidance is deduplicated across enriched hits and keeps per-tool order", async () => {
  const registry = [
    tool("notes_read", { description: "Read or write notes.", guidance: ["Second step.", "First step.", "Second step."] }),
    tool("notes_write", { description: "Read or write notes.", guidance: ["First step.", "Save after writing."] }),
  ];
  const result = await search(registry, { query: "notes read write" });
  expect(new Set(result.guidance)).toEqual(new Set(["Second step.", "First step.", "Save after writing."]));
  expect(result.guidance).toHaveLength(3);
  const own = (await describeTool(registry, "notes_read")).guidance!;
  expect(own).toEqual(["Second step.", "First step."]);
});

test("describe prefers the full ID and refuses an ambiguous short name", async () => {
  const registry = [connector("a", "lookup"), connector("b", "lookup"), tool("lookup_all")];
  await expect(describeTool(registry, "lookup")).rejects.toMatchObject({ code: "unknown_tool" });
  expect((await describeTool(registry, "mcp__b__lookup")).id).toBe("mcp__b__lookup");
  await expect(describeTool(registry, " mcp__b__lookup")).rejects.toMatchObject({ code: "unknown_tool" });
});

test("call resolution needs the exact full ID", () => {
  const notes = tool("read_notes");
  const remote = connector("docs", "fetch");
  const { execute } = createCatalogTools([notes, remote]);
  expect(execute.resolveCall!({ id: "ownbot.read_notes", arguments: {} })).toBe(notes);
  expect(execute.resolveCall!({ id: "mcp__docs__fetch", arguments: { value: 1 } })).toBe(remote);
  for (const id of ["OWNBOT.read_notes", "Read_Notes", "fetch", "tool_search", "ownbot_browser.read_notes"]) {
    expect(() => execute.resolveCall!({ id, arguments: {} })).toThrow(expect.objectContaining({ code: "unknown_tool" }));
  }
});

test("string limits count UTF-16 code units", () => {
  const input = createCatalogTools([]).browse[0]!.inputSchema;
  expect(input.safeParse({ query: "😀".repeat(100) }).success).toBe(true);
  expect(input.safeParse({ query: "😀".repeat(100) + "a" }).success).toBe(false);
});

test("the catalog does not mutate the registry it is given", () => {
  const registry = Object.freeze([tool("zeta"), tool("alpha"), connector("docs", "beta")]);
  const names = registry.map((entry) => entry.name);
  createCatalogTools(registry);
  expect(registry.map((entry) => entry.name)).toEqual(names);
});

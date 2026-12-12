import { describe, expect, test } from "vitest";
import {
  type CatalogTool,
  TOOL_SEARCH_LIMIT,
  catalogSearchDescription,
  findCatalogTool,
  searchCatalog,
} from "./lazy-tool-catalog.ts";

const tool = (name: string, fields: Partial<CatalogTool> = {}): CatalogTool => ({
  name: `mcp__docs__${name}`,
  shortName: name,
  description: `Does ${name}`,
  inputSchema: { type: "object" },
  readOnly: false,
  group: "docs",
  ...fields,
});

describe("searchCatalog", () => {
  const tools = [tool("write_file"), tool("read_file", { readOnly: true }), tool("ping", { group: "ops", name: "mcp__ops__ping", description: "Tìm máy chủ" })];

  test("tokenizes camel case and separators and ranks ties independent of discovery order", () => {
    const entries = [tool("createIssue"), tool("create-issue"), tool("delete_issue")];
    const forward = searchCatalog(entries, { query: "CREATE issue", limit: 5 });
    expect(forward).toEqual(searchCatalog([...entries].reverse(), { query: "CREATE issue", limit: 5 }));
    expect("tools" in forward && forward.tools.map((hit) => hit.id)).toEqual(["mcp__docs__create-issue", "mcp__docs__createIssue"]);
  });

  test("an exact short name comes first, then names it starts, whatever sorts before them", () => {
    const many = [...Array.from({ length: 12 }, (_, index) => tool(`a_search_${String(index).padStart(2, "0")}`)), tool("search_files"), tool("search")];
    const found = searchCatalog(many, { query: "search" });
    expect("tools" in found && found.tools.slice(0, 3).map((hit) => hit.id)).toEqual(["mcp__docs__search", "mcp__docs__search_files", "mcp__docs__a_search_00"]);
  });

  test("an empty query lists full ids by source", () => {
    expect(searchCatalog(tools, {})).toEqual({
      index: [
        { group: "docs", names: ["mcp__docs__read_file", "mcp__docs__write_file"] },
        { group: "ops", names: ["mcp__ops__ping"] },
      ],
    });
  });

  test("a group expands one source; an unknown one says so", () => {
    expect(searchCatalog(tools, { group: "ops" })).toEqual({ group: "ops", names: ["mcp__ops__ping"] });
    expect(searchCatalog(tools, { group: "nope" })).toEqual({ group: "nope", names: [], error: "Unknown or empty group" });
  });

  test("a query ranks name matches over description matches and finds non-ASCII text", () => {
    expect(searchCatalog(tools, { query: "file" })).toEqual({
      tools: [
        { id: "mcp__docs__read_file", description: "Does read_file", readOnly: true },
        { id: "mcp__docs__write_file", description: "Does write_file", readOnly: false },
      ],
    });
    expect(searchCatalog(tools, { query: "TÌM" })).toMatchObject({ tools: [{ id: "mcp__ops__ping" }] });
    expect(searchCatalog(tools, { query: "absent" })).toEqual({ tools: [] });
  });

  test("results are bounded, whatever limit is asked for", () => {
    const many = Array.from({ length: 30 }, (_, index) => tool(`t${index}`));
    expect(searchCatalog(many, { query: "does", limit: 99 })).toMatchObject({ tools: { length: TOOL_SEARCH_LIMIT } });
    expect(searchCatalog(many, { query: "does", limit: 2 })).toMatchObject({ tools: { length: 2 } });
  });

  test("names over the index budget become counts per source", () => {
    const many = Array.from({ length: 201 }, (_, index) => tool(`t${index}`));
    expect(searchCatalog(many, {})).toEqual({ groups: [{ group: "docs", count: 201 }], hint: expect.any(String) });
    expect(searchCatalog(many, { group: "docs" })).toEqual({ group: "docs", count: 201, hint: expect.any(String) });
  });
});

describe("findCatalogTool", () => {
  const twin = tool("same", { name: "mcp__ops__same", group: "ops" });
  const tools = [tool("a"), tool("same"), twin];

  test("takes a full id, or a short name only one tool has", () => {
    expect(findCatalogTool(tools, "mcp__docs__a")).toBe(tools[0]);
    expect(findCatalogTool(tools, "a")).toBe(tools[0]);
    expect(findCatalogTool(tools, "mcp__ops__same")).toBe(twin);
  });

  test.each(["same", "absent", "MCP__DOCS__A", "A", ""])("%j names no one tool", (id) => {
    expect(findCatalogTool(tools, id)).toBeUndefined();
  });
});

describe("catalogSearchDescription", () => {
  test("describes the ids by source returned by an empty query when the full index fits", () => {
    const entries = [tool("a"), tool("b", { group: "ops", name: "mcp__ops__b" })];
    const result = searchCatalog(entries, {});
    expect(result).toEqual({ index: [
      { group: "docs", names: ["mcp__docs__a"] },
      { group: "ops", names: ["mcp__ops__b"] },
    ] });
    expect(catalogSearchDescription(entries, "MCP")).toBe(
      "Search connected MCP tools. Empty query lists ids by source. Pass group to expand one source.\ndocs:\n  mcp__docs__a\nops:\n  mcp__ops__b",
    );
  });

  test.each([201, 100])("retains every source and the groups that fit when %i names exceed a budget", (count) => {
    const entries = Array.from({ length: count }, (_, index) => tool(`github_tool_${index}`, { group: "github" }));
    entries.push(tool("send_email", { group: "gmail", name: "composio__gmail__GMAIL_SEND" }));
    const description = catalogSearchDescription(entries, "connector");
    expect(description).toContain(`Sources: github (${count}), gmail (1)`);
    expect(description).toContain("composio__gmail__GMAIL_SEND");
    expect(description).not.toContain("github_tool_0");
  });

  test("carries the ids while they fit, and source counts when they do not", () => {
    expect(catalogSearchDescription([tool("a")], "MCP")).toContain("mcp__docs__a");
    const many = Array.from({ length: 201 }, (_, index) => tool(`t${index}`));
    expect(catalogSearchDescription(many, "MCP")).not.toContain("mcp__docs__");
  });
});

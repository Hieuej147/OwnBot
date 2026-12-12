import { describe, expect, test } from "vitest";
import { BotMcpGrantBodySchema, ConnectMcpCredentialBodySchema, CONNECTORS_EXECUTE_TOOL, CreateMcpServerBodySchema, McpServerSlugSchema, UpdateMcpServerBodySchema, storedCallTarget } from "./mcp.ts";
import { TOOL_CALL } from "./tool-catalog.ts";
import { PolicyRuleMatchSchema } from "./policy.ts";

describe("MCP contracts", () => {
  test.each(["a", "docs", "0-x_y", "a-", "a".repeat(24), `${"a".repeat(23)}b`])("the slug %s is valid", (slug) => {
    expect(McpServerSlugSchema.safeParse(slug).success).toBe(true);
  });

  test.each(["", "Docs", "-a", "_a", "a__b", "a_", "a b", "a".repeat(25), `${"a".repeat(23)}_`, "tiếng"])("the slug %j is refused", (slug) => {
    expect(McpServerSlugSchema.safeParse(slug).success).toBe(false);
  });

  test("a rule on servers takes slugs only: a typo fails closed instead of never matching", () => {
    expect(PolicyRuleMatchSchema.safeParse({ servers: ["docs"] }).success).toBe(true);
    expect(PolicyRuleMatchSchema.safeParse({ servers: ["Docs"] }).success).toBe(false);
    expect(PolicyRuleMatchSchema.safeParse({ servers: [] }).success).toBe(false);
  });

  test("an update cannot change the slug, the revision or the owner", () => {
    for (const body of [{ slug: "x" }, { revision: 9 }, { userId: "u" }, {}]) {
      expect(UpdateMcpServerBodySchema.safeParse(body).success).toBe(false);
    }
  });

  describe("an endpoint carries no credentials", () => {
    const body = (endpoint: string) => ({ slug: "docs", name: "x", transport: "sse", endpoint });

    test.each(["https://u:p@mcp.example.com/mcp", "https://u@mcp.example.com/mcp", "https://mcp.example.com/mcp?api_key=abc", "https://mcp.example.com/mcp?"])("%s is refused on create and on update", (endpoint) => {
      expect(CreateMcpServerBodySchema.safeParse(body(endpoint)).success).toBe(false);
      expect(UpdateMcpServerBodySchema.safeParse({ endpoint }).success).toBe(false);
    });

    test.each(["https://mcp.example.com/mcp", "http://127.0.0.1:8123/mcp", "not a url"])("%s passes: the server's check decides the rest", (endpoint) => {
      expect(CreateMcpServerBodySchema.safeParse(body(endpoint)).success).toBe(true);
    });
  });

  test.each([CONNECTORS_EXECUTE_TOOL, TOOL_CALL])("a stored %s envelope stands for its target; malformed envelopes stay unchanged", (name) => {
    const wrapper = (args: string) => ({ name, arguments: args });
    expect(storedCallTarget(wrapper('{"id":"mcp__docs__write","arguments":{"q":"tiếng Việt"}}'))).toEqual({
      name: "mcp__docs__write",
      arguments: '{"q":"tiếng Việt"}',
    });
    const direct = { name: "mcp__docs__write", arguments: '{"id":"x","arguments":{}}' };
    expect(storedCallTarget(direct)).toBe(direct);
    for (const malformed of ["not json", "null", "[]", '{"id":1,"arguments":{}}', '{"id":"x"}', '{"id":"x","arguments":[]}', '{"id":"x","arguments":null}']) {
      expect(storedCallTarget(wrapper(malformed)).name).toBe(name);
    }
  });

  test("a personal credential accepts a header value for one server revision and reports no submitted data", () => {
    const value = "Bearer fixture-token";
    const valid = { value, serverRevision: 2 };
    expect(ConnectMcpCredentialBodySchema.parse(valid)).toEqual(valid);
    for (const input of [{ ...valid, userId: "another" }, { ...valid, [value]: true },
      { ...valid, value: `${value}\r\n` }, { value }]) {
      const parsed = ConnectMcpCredentialBodySchema.safeParse(input);
      expect(parsed.success).toBe(false);
      expect(JSON.stringify(parsed.error)).not.toContain(value);
    }
  });

  test("a grant names tools by a server's tool names, or all of them", () => {
    expect(BotMcpGrantBodySchema.safeParse({ allowAllTools: false, allowedTools: ["search"] }).success).toBe(true);
    expect(BotMcpGrantBodySchema.safeParse({ allowAllTools: true, allowedTools: [] }).success).toBe(true);
    expect(BotMcpGrantBodySchema.safeParse({ allowAllTools: true, allowedTools: ["search"] }).success).toBe(false);
    expect(BotMcpGrantBodySchema.safeParse({ allowAllTools: false, allowedTools: ["../x"] }).success).toBe(false);
  });
});

test("MCP connector creation refuses the retired stdio transport", () => {
  expect(CreateMcpServerBodySchema.safeParse({ slug: "echo", name: "Echo", transport: "stdio", profile: "echo" }).success).toBe(false);
  expect(UpdateMcpServerBodySchema.safeParse({ transport: "stdio" }).success).toBe(false);
  expect(UpdateMcpServerBodySchema.safeParse({ profile: "echo", secretBindings: [] }).success).toBe(false);
});

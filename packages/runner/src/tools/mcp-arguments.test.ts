import { Ajv } from "ajv";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { MCP_TOOL_SCHEMA_MAX_BYTES, TOOL_RESULT_MAX_BYTES } from "@ownbot/contracts";
import { mcpInputSchema, mcpSchemaCompiles } from "./mcp-arguments.ts";

const valid = (schema: Record<string, unknown>, value: unknown) => mcpInputSchema(schema).safeParse(value).success;

describe("MCP tool arguments", () => {
  const schema = {
    type: "object",
    properties: { q: { type: "string" }, count: { type: "integer" } },
    required: ["q"],
    additionalProperties: false,
  };

  test("arguments are checked against the server's schema and returned untouched", () => {
    const input = { q: "tiếng Việt", count: 2 };
    expect(mcpInputSchema(schema).parse(input)).toBe(input);
    expect(valid(schema, { count: 2 })).toBe(false);
    expect(valid(schema, { q: "a", count: "2" })).toBe(false);
    expect(valid(schema, { q: "a", extra: true })).toBe(false);
  });

  test.each([[null], [[]], ["text"], [1]])("%j is not an arguments object, whatever the schema says", (value) => {
    expect(valid({}, value)).toBe(false);
  });

  test("a 2020-12 schema with $defs compiles, as MCP servers declare them", () => {
    const declared = {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: { item: { $ref: "#/$defs/item" } },
      $defs: { item: { type: "string" } },
    };
    expect(valid(declared, { item: "a" })).toBe(true);
    expect(valid(declared, { item: 1 })).toBe(false);
  });

  test("a regular expression of the remote never runs, so it cannot stall the server", () => {
    const hostile = {
      type: "object",
      properties: { q: { type: "string", pattern: "^(a+)+$" } },
      patternProperties: { "^(b+)+$": { type: "string" } },
      additionalProperties: false,
    };
    const started = performance.now();
    expect(valid(hostile, { q: `${"a".repeat(64)}!` })).toBe(true);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  describe("never stricter than the server's schema, with no regular expression run", () => {
    // Hangs on these inputs if it ever runs: exponential backtracking on a long non-matching string.
    const CATASTROPHIC = "^(a+)+$";
    const HOSTILE = `${"a".repeat(64)}!`;

    const dynamic = {
      type: "object",
      properties: { q: { type: "string" } },
      patternProperties: { "^x-": { type: "number" } },
      additionalProperties: false,
    };

    test("patternProperties + additionalProperties:false accepts a matching dynamic key", () => {
      expect(valid(dynamic, { "x-a": 1 })).toBe(true);
    });

    test("an explicitly listed property with a wrong type is still rejected", () => {
      expect(valid(dynamic, { q: 1 })).toBe(false);
      expect(valid(dynamic, { q: 1, "x-a": 1 })).toBe(false);
    });

    test("a dynamic value no pattern subschema or additionalProperties could accept is rejected", () => {
      expect(valid(dynamic, { "x-a": "text" })).toBe(false);
      const withSchema = { ...dynamic, additionalProperties: { type: "boolean" } };
      expect(valid(withSchema, { other: true })).toBe(true);
      expect(valid(withSchema, { "x-a": 1 })).toBe(true);
      expect(valid(withSchema, { other: "text" })).toBe(false);
    });

    test.each([
      ["a property", { type: "object", properties: { nested: dynamic } }, { nested: { "x-a": 1 } }],
      ["$defs", { type: "object", properties: { nested: { $ref: "#/$defs/d" } }, $defs: { d: dynamic } }, { nested: { "x-a": 1 } }],
      ["definitions", { type: "object", properties: { nested: { $ref: "#/definitions/d" } }, definitions: { d: dynamic } }, { nested: { "x-a": 1 } }],
      ["items", { type: "object", properties: { list: { type: "array", items: dynamic } } }, { list: [{ "x-a": 1 }] }],
      ["allOf", { allOf: [dynamic] }, { "x-a": 1 }],
      ["anyOf", { anyOf: [dynamic] }, { "x-a": 1 }],
      ["oneOf", { oneOf: [dynamic, { type: "array" }] }, { "x-a": 1 }],
    ])("the same holds nested in %s", (_name, schema, value) => {
      expect(valid(schema, value)).toBe(true);
    });

    test.each([
      ["not", { type: "object", properties: { id: { type: "string", not: { pattern: "^tmp" } } } }, { id: "abc" }],
      ["oneOf", { type: "object", properties: { id: { oneOf: [{ type: "string", pattern: "^a" }, { type: "string", pattern: "^b" }] } } }, { id: "a1" }],
      ["if", { type: "object", properties: { id: { type: "string", if: { pattern: "^a" }, then: { maxLength: 2 } } } }, { id: "bbbb" }],
      ["not through $ref", { type: "object", properties: { id: { type: "string", not: { $ref: "#/$defs/p" } } }, $defs: { p: { pattern: "^tmp" } } }, { id: "abc" }],
    ])("a pattern under %s cannot reject what the server accepts", (_name, schema, value) => {
      expect(valid(schema, value)).toBe(true);
    });

    test("oneOf loosened to anyOf still rejects what no branch accepts, beside an anyOf of its own", () => {
      const schema = {
        type: "object",
        properties: { id: { anyOf: [{ minLength: 1 }], oneOf: [{ type: "string", pattern: "^a" }, { type: "number" }] } },
      };
      expect(valid(schema, { id: "a1" })).toBe(true);
      expect(valid(schema, { id: true })).toBe(false);
      expect(valid(schema, { id: "" })).toBe(false);
    });

    test("a parameter named pattern is a parameter, not a keyword", () => {
      const schema = { type: "object", properties: { pattern: { type: "string" } }, required: ["pattern"], additionalProperties: false };
      expect(valid(schema, { pattern: "^a" })).toBe(true);
      expect(valid(schema, {})).toBe(false);
      expect(valid(schema, { pattern: 1 })).toBe(false);
    });

    test.each([
      ["pattern", { type: "object", properties: { q: { type: "string", pattern: CATASTROPHIC } } }, { q: HOSTILE }],
      ["patternProperties", { type: "object", patternProperties: { [CATASTROPHIC]: { type: "string" } }, additionalProperties: false }, { [HOSTILE]: "v" }],
      ["propertyNames.pattern", { type: "object", propertyNames: { pattern: CATASTROPHIC } }, { [HOSTILE]: 1 }],
      ["a pattern in $defs", { type: "object", properties: { q: { $ref: "#/$defs/d" } }, $defs: { d: { pattern: CATASTROPHIC } } }, { q: HOSTILE }],
      ["a pattern under not", { type: "object", properties: { q: { not: { pattern: CATASTROPHIC } } } }, { q: HOSTILE }],
    ])("%s neither hangs nor rejects", (_name, schema, value) => {
      expect(valid(schema, value)).toBe(true);
    });
  });

  test.each([
    ["an unresolved $ref", { type: "object", properties: { a: { $ref: "https://example.invalid/schema.json" } } }],
    ["an oversized schema", { type: "object", description: "x".repeat(100_001) }],
    ["an unknown type", { type: "nonsense" }],
  ])("%s does not compile, so discovery can drop it, and no arguments are valid", (_name, schema) => {
    expect(mcpSchemaCompiles(schema)).toBe(false);
    expect(valid(schema, {})).toBe(false);
  });

  describe("schema size", () => {
    const sized = (bytes: number, unit = "x") => {
      const room = bytes - Buffer.byteLength(JSON.stringify({ type: "object", description: "" }), "utf8");
      return { type: "object", description: unit.repeat(Math.floor(room / Buffer.byteLength(unit, "utf8"))) };
    };

    test("the limit leaves room for the rest of a load result inside a tool result", () => {
      expect(MCP_TOOL_SCHEMA_MAX_BYTES).toBeLessThan(TOOL_RESULT_MAX_BYTES);
      expect(MCP_TOOL_SCHEMA_MAX_BYTES).toBeLessThanOrEqual(100_000);
    });

    test("one at the limit compiles, one byte over does not, and a 70 kB one does not", () => {
      expect(mcpSchemaCompiles(sized(MCP_TOOL_SCHEMA_MAX_BYTES))).toBe(true);
      expect(mcpSchemaCompiles(sized(MCP_TOOL_SCHEMA_MAX_BYTES + 1))).toBe(false);
      expect(mcpSchemaCompiles(sized(70_000))).toBe(false);
    });

    test("the limit counts bytes, not characters", () => {
      const characters = MCP_TOOL_SCHEMA_MAX_BYTES - 100;
      expect(mcpSchemaCompiles({ type: "object", description: "ệ".repeat(characters) })).toBe(false);
    });
  });

  test("one schema object compiles once, across discovery and every call; another object compiles for itself", () => {
    const compile = vi.spyOn(Ajv.prototype, "compile");
    onTestFinished(() => compile.mockRestore());
    const first = { type: "object", properties: { q: { type: "string" } } };

    expect(mcpSchemaCompiles(first)).toBe(true);
    const input = mcpInputSchema(first);
    expect(input.safeParse({ q: "a" }).success).toBe(true);
    expect(input.safeParse({ q: 1 }).success).toBe(false);
    expect(mcpInputSchema(first).safeParse({ q: "a" }).success).toBe(true);
    expect(compile).toHaveBeenCalledTimes(1);

    expect(mcpSchemaCompiles({ ...first })).toBe(true);
    expect(compile).toHaveBeenCalledTimes(2);
  });

  test("a schema that does not compile is tried once", () => {
    const compile = vi.spyOn(Ajv.prototype, "compile");
    onTestFinished(() => compile.mockRestore());
    const broken = { type: "nonsense" };
    expect(mcpSchemaCompiles(broken)).toBe(false);
    expect(mcpSchemaCompiles(broken)).toBe(false);
    expect(compile).toHaveBeenCalledTimes(1);
  });
});

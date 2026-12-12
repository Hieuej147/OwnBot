import { describe, expect, test } from "vitest";
import { CreateMcpServerBodySchema, UpdateMcpServerBodySchema } from "./mcp.ts";
import { CreateSecretBodySchema, RotateSecretBodySchema, SECRET_VALUE_MAX_BYTES } from "./secrets.ts";

describe("secret bodies", () => {
  test.each([
    ["a name of 64 characters", "a".repeat(64), true],
    ["letters, digits, space and . _ -", "Prod key_1.v2-x", true],
    ["a name of 65 characters", "a".repeat(65), false],
    ["an empty name", "", false],
    ["only spaces", "   ", false],
    ["a slash", "a/b", false],
    ["Vietnamese letters", "khóa", false],
  ])("%s", (_name, name, accepted) => {
    expect(CreateSecretBodySchema.safeParse({ name, value: "long-enough" }).success).toBe(accepted);
  });

  test.each([
    ["exactly 8 KiB", "x".repeat(SECRET_VALUE_MAX_BYTES), true],
    ["one byte more", "x".repeat(SECRET_VALUE_MAX_BYTES + 1), false],
    ["8 KiB counted in bytes, not characters", "é".repeat(SECRET_VALUE_MAX_BYTES / 2 + 1), false],
    ["empty", "", false],
    ["only spaces", "   ", false],
    ["a leading space", " long-enough", false],
    ["a trailing space", "long-enough ", false],
    ["a trailing tab", "long-enough\t", false],
    ["7 characters", "1234567", false],
    ["8 characters", "12345678", true],
    ["a scheme with a short token", "Bearer abc", false],
    ["a scheme with an 8-character token", "Bearer 12345678", true],
    ["a line break", "a\r\nX-Evil: 1", false],
    ["a NUL", "a\u0000b", false],
    ["text no header can carry", "mật khẩu", false],
    ["a bearer token", "Bearer abc.def.ghi", true],
  ])("a value: %s", (_name, value, accepted) => {
    expect(RotateSecretBodySchema.safeParse({ value }).success).toBe(accepted);
  });

  test("a refusal never quotes the value", () => {
    const value = "sentinel-value\u0001";
    const parsed = CreateSecretBodySchema.safeParse({ name: "n", value });
    expect(parsed.success).toBe(false);
    expect(JSON.stringify(parsed.error?.issues.map((issue) => [issue.path, issue.message]))).not.toContain("sentinel-value");
  });

  test("id, owner and sealed fields are not accepted from the body", () => {
    for (const extra of ["id", "userId", "ciphertext", "keyVersion"]) {
      expect(CreateSecretBodySchema.safeParse({ name: "n", value: "long-enough", [extra]: "x" }).success).toBe(false);
    }
  });
});

describe("a server's secret reference", () => {
  const secretId = "6f1c9d3e-7a54-4b21-9c10-0d7e2f6a1b34";
  const server = { slug: "docs", name: "Docs", transport: "sse", endpoint: "https://mcp.example/sse" };

  test.each([
    ["both", { secretId, secretHeader: "Authorization" }, true],
    ["neither", {}, true],
    ["the id alone", { secretId }, false],
    ["the header alone", { secretHeader: "X-Key" }, false],
    ["a header with a space", { secretId, secretHeader: "bad header" }, false],
    ["a framing header", { secretId, secretHeader: "Content-Length" }, false],
    ["a header the MCP client sets", { secretId, secretHeader: "Mcp-Session-Id" }, false],
    ["an id that is no uuid", { secretId: "x", secretHeader: "X-Key" }, false],
  ])("on create: %s", (_name, fields, accepted) => {
    expect(CreateMcpServerBodySchema.safeParse({ ...server, ...fields }).success).toBe(accepted);
  });

  test.each([
    ["both", { secretId, secretHeader: "X-Key" }, true],
    ["both null", { secretId: null, secretHeader: null }, true],
    ["the header alone", { secretHeader: "X-Key" }, false],
    ["one null", { secretId, secretHeader: null }, false],
    ["the other null", { secretId: null, secretHeader: "X-Key" }, false],
  ])("on update: %s", (_name, fields, accepted) => {
    expect(UpdateMcpServerBodySchema.safeParse(fields).success).toBe(accepted);
  });

  test("an id in upper case is the same reference", () => {
    const parsed = UpdateMcpServerBodySchema.parse({ secretId: secretId.toUpperCase(), secretHeader: "X-Key" });
    expect("secretId" in parsed && parsed.secretId).toBe(secretId);
  });
});

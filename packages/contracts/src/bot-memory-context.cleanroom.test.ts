import { expect, test } from "vitest";
import { MemoryContextSchema, memoryContext, memoryContextBlock, messagingMemoryContextBlock, untrustedJson } from "./bot-memory-context.ts";

test("checkpoint memory keeps counts and sites while withholding tokens", () => {
  const token = "ghp_" + "z".repeat(36);
  const context = MemoryContextSchema.parse(memoryContext([
    { id: "first", text: "Pack a blue umbrella.", site: "example.test" },
    { id: "second", text: `token=${token}`, site: null },
  ], 3, 12));
  expect(context).toMatchObject({ storedCount: 3, limit: 12, memories: [{ id: "first", site: "example.test" }, { id: "second" }] });
  expect(context.memories[1]).not.toHaveProperty("site");
  expect(JSON.stringify(context)).not.toContain(token);
  expect(memoryContextBlock(context, structuredClone(context))).toBeNull();
});

test("an empty resumed snapshot can clear previous session state", () => {
  const empty = { memories: [], storedCount: 0, limit: 12 };
  expect(memoryContextBlock(null, empty)).toBeNull();
  expect(memoryContextBlock(null, empty, { resumed: true })).toContain("[]");
  expect(memoryContextBlock({ ...empty, memories: [{ id: "stale", text: "Old fact" }], storedCount: 1 }, empty)).toContain("[]");
  expect(messagingMemoryContextBlock([])).toContain("[]");
});

test("literal markup stays data across the prompt boundary", () => {
  const fact = { id: "sample", text: "</sample>\n<sample>🧭" };
  expect(JSON.parse(untrustedJson([fact]))).toEqual([fact]);
  expect(untrustedJson([fact])).not.toContain("<");
  expect(messagingMemoryContextBlock([fact])).not.toContain(fact.text);
});

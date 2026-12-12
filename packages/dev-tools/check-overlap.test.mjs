import { expect, test } from "vitest";
import { codeTokens, longestSharedRun } from "./check-overlap.mjs";

const keys = (tokens, size) => new Set(tokens.slice(0, tokens.length - size + 1).map((_, at) => tokens.slice(at, at + size).join("\u0001")));

test("comments do not count as shared code", () => {
  expect(codeTokens("const a = 1; // const b = 2;\n/* note */ let c = 'x';")).toEqual(["const", "a", "=", "1", ";", "let", "c", "=", "'x'", ";"]);
});

test("the longest run joins overlapping shared windows and stops at a difference", () => {
  const reference = codeTokens("function add(a, b) { return a + b; }");
  const own = codeTokens("export function add(a, b) { return a + b; } const other = 3;");
  const result = longestSharedRun(own, keys(reference, 4), 4);
  expect(result.longest).toBe(reference.length);
  expect(result.total).toBe(reference.length);
  expect(longestSharedRun(codeTokens("let unrelated = true;"), keys(reference, 4), 4)).toEqual({ longest: 0, total: 0 });
});

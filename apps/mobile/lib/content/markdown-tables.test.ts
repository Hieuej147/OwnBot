import { expect, test } from "vitest";
import { mobileMarkdownTables } from "./markdown-tables";

test("sorts a mobile table by its visible cell text while leaving the original cell markup in place", () => {
  const text = [
    "See the totals:",
    "",
    "| **Place** | Cost |",
    "| --- | ---: |",
    "| [Việt Nam][vn] | [$1,200](https://example.test/) |",
    "| 日本 | `$20` |",
    "| A \\| B | **12%** |",
    "",
    "[vn]: https://example.test/vn",
  ].join("\n");
  const { markdown, targets } = mobileMarkdownTables(text, "sort", new Map([[0, { column: 1, direction: "ascending" }]]));
  expect(targets.get("#sort-0-1")).toEqual({ table: 0, column: 1 });
  expect(markdown.split("\n").slice(2, 7)).toEqual([
    "| **Place** [↕](#sort-0-0) | [Cost ↑](#sort-0-1) |",
    "| --- | ---: |",
    "| A \\| B | **12%** |",
    "| 日本 | `$20` |",
    "| [Việt Nam][vn] | [$1,200](https://example.test/) |",
  ]);
  expect(markdown.endsWith("[vn]: https://example.test/vn")).toBe(true);
});

test("keeps single-row tables and table-shaped fenced code plain", () => {
  const text = [
    "~~~markdown",
    "| Place | Cost |",
    "| --- | --- |",
    "| Việt Nam | 10 |",
    "| 日本 | 2 |",
    "~~~",
    "",
    "| Place | Cost |",
    "| --- | --- |",
    "| Việt Nam | 10 |",
  ].join("\n");
  const result = mobileMarkdownTables(text, "sort", new Map());
  expect(result.markdown).toBe(text);
  expect(result.targets.size).toBe(0);
});

import { expect, test } from "vitest";
import { nextTableSort, normalizeTableFilter, parseTableValue, tableRowOrder } from "./a2ui-table.ts";

test("sorts numeric strings before words, in numeric order, with stable ties and blanks last", () => {
  const rows = ["$1,200", "12%", "-3.25", "", "Plan 10", "Plan 2", "1.200.000 ₫", "12", "  "]
    .map((value, index) => ({ label: `Row ${index + 1}`, values: [value] }));
  expect(tableRowOrder(rows, "", { column: 1, direction: "ascending" })).toEqual([2, 1, 7, 0, 6, 5, 4, 3, 8]);
  expect(tableRowOrder(rows, "", { column: 1, direction: "descending" })).toEqual([4, 5, 6, 0, 1, 7, 2, 3, 8]);
  expect(tableRowOrder(rows, " PLAN ", { column: 1, direction: "ascending" })).toEqual([5, 4]);
});

test.each([
  [" 1.200 ₫ ", { kind: "number", value: 1200 }],
  ["$1,200", { kind: "number", value: 1200 }],
  ["12.5%", { kind: "number", value: 12.5 }],
  ["-0.5", { kind: "number", value: -0.5 }],
  ["2024-02-29", { kind: "date", value: Date.UTC(2024, 1, 29) }],
  ["2025-02-29", { kind: "text", value: "2025-02-29" }],
  ["Việt", { kind: "text", value: "Việt" }],
  ["東京", { kind: "text", value: "東京" }],
  [" ", { kind: "empty", value: "" }],
])("parses the table value %j", (text, value) => {
  expect(parseTableValue(text)).toEqual(value);
});

test("sorts dates chronologically and keeps equally sorted rows in their source order", () => {
  const rows = ["2025-12-01", "2024-02-29", "2025-01-01", "2024-02-29", ""]
    .map((value, index) => ({ label: String(index), values: [value] }));
  const ascending = nextTableSort(undefined, 1);
  const descending = nextTableSort(ascending, 1);
  expect(tableRowOrder(rows, "", ascending)).toEqual([1, 3, 2, 0, 4]);
  expect(tableRowOrder(rows, "", descending)).toEqual([0, 2, 1, 3, 4]);
  expect(tableRowOrder(rows, "", nextTableSort(descending, 1))).toEqual([0, 1, 2, 3, 4]);
});

test("folds Latin accents and Vietnamese đ for filtering and sorts Japanese labels naturally", () => {
  const rows = [
    { label: "項目10", values: ["Đà Nẵng"] },
    { label: "項目2", values: ["Việt Nam"] },
    { label: "項目2", values: ["Vie\u0323\u0302t Nam"] },
    { label: "項目1", values: ["とうきょう"] },
  ];
  expect(normalizeTableFilter("  ĐÀ NẴNG ")).toBe("da nang");
  expect(normalizeTableFilter("が")).toBe("が");
  expect(tableRowOrder(rows, " VIET ", undefined)).toEqual([1, 2]);
  expect(tableRowOrder(rows, "DA NANG", undefined)).toEqual([0]);
  expect(tableRowOrder(rows, "項目", { column: 0, direction: "ascending" })).toEqual([3, 1, 2, 0]);
});

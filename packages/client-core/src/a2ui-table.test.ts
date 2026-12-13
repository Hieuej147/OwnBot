import { expect, test } from "vitest";
import { tableRowOrder } from "./a2ui-table.ts";

test("sorts numeric strings before words, in numeric order, with stable ties and blanks last", () => {
  const rows = ["$1,200", "12%", "-3.25", "", "Plan 10", "Plan 2", "1.200.000 ₫", "12", "  "]
    .map((value, index) => ({ label: `Row ${index + 1}`, values: [value] }));
  expect(tableRowOrder(rows, "", { column: 1, direction: "ascending" })).toEqual([2, 1, 7, 0, 6, 5, 4, 3, 8]);
  expect(tableRowOrder(rows, "", { column: 1, direction: "descending" })).toEqual([4, 5, 6, 0, 1, 7, 2, 3, 8]);
  expect(tableRowOrder(rows, " PLAN ", { column: 1, direction: "ascending" })).toEqual([5, 4]);
});

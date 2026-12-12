export const plainTableNumber = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?$/i;
const formattedNumber = /^[+-]?\s*[$€£¥₫]?\s*[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?%?$/;
// "1.200" alone may be a decimal, so dots group digits only when repeated or before a dong sign.
const dottedNumber = /^[+-]?(?:\d{1,3}(?:\.\d{3}){2,}|\d{1,3}(?:\.\d{3})*(?=\s*(?:₫|đ|vnd)$))(?:\s*(?:₫|đ|vnd))?$/i;
const collator = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });
type TableCell = string | number;
export type TableRow = { label: string; values: TableCell[] };
export type TableSort = { column: number; direction: "ascending" | "descending" };

function numberIn(text: string) {
  if (dottedNumber.test(text)) return Number(text.replace(/[^\d+-]/g, ""));
  if (!plainTableNumber.test(text) && !formattedNumber.test(text)) return;
  const value = Number(text.replace(/[$€£¥₫,%\s]/g, ""));
  return Number.isFinite(value) ? value : undefined;
}

export function tableRowOrder(rows: TableRow[], query: string, sort: TableSort | undefined) {
  const match = query.trim().toLowerCase();
  const indices = rows.flatMap((row, index) => [row.label, ...row.values].some((value) =>
    String(value).toLowerCase().includes(match)) ? [index] : []);
  if (!sort) return indices;
  const cells = rows.map(({ label, values }) => {
    const value = String((sort.column === 0 ? label : values[sort.column - 1]) ?? "").trim();
    return { value, number: numberIn(value) };
  });
  return indices.sort((left, right) => {
    const a = cells[left]!;
    const b = cells[right]!;
    if (!a.value || !b.value) return Number(!a.value) - Number(!b.value);
    const compared = a.number !== undefined && b.number !== undefined ? a.number - b.number
      : a.number !== undefined ? -1 : b.number !== undefined ? 1 : collator.compare(a.value, b.value);
    return sort.direction === "ascending" ? compared : -compared;
  });
}

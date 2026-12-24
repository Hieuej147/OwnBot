export const plainTableNumber = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?$/i;
const formattedNumber = /^[+-]?\s*[$€£¥₫]?\s*[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?%?$/;
// "1.200" alone may be a decimal, so dots group digits only when repeated or before a dong sign.
const dottedNumber = /^[+-]?(?:\d{1,3}(?:\.\d{3}){2,}|\d{1,3}(?:\.\d{3})*(?=\s*(?:₫|đ|vnd)$))(?:\s*(?:₫|đ|vnd))?$/i;
const collator = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });
type TableCell = string | number;
export type TableRow = { label: string; values: TableCell[] };
export type TableSort = { column: number; direction: "ascending" | "descending" };

export function nextTableSort(sort: TableSort | undefined, column: number): TableSort | undefined {
  if (sort?.column !== column) return { column, direction: "ascending" };
  if (sort.direction === "ascending") return { column, direction: "descending" };
}

export function normalizeTableFilter(text: string) {
  return text.trim().toLowerCase().normalize("NFD").replace(/(\p{Script=Latin})\p{M}+/gu, "$1").replaceAll("đ", "d").normalize("NFC");
}

function numberIn(text: string) {
  const dotted = dottedNumber.test(text);
  if (!dotted && !plainTableNumber.test(text) && !formattedNumber.test(text)) return;
  const value = Number(dotted ? text.replace(/[^\d+-]/g, "") : text.replace(/[$€£¥₫,%\s]/g, ""));
  return Number.isFinite(value) ? value : undefined;
}

export function parseTableValue(text: string) {
  const value = text.trim();
  if (!value) return { kind: "empty", value } as const;
  const number = numberIn(value);
  if (number !== undefined) return { kind: "number", value: number } as const;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const date = new Date(value);
    if (Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value) {
      return { kind: "date", value: date.getTime() } as const;
    }
  }
  return { kind: "text", value } as const;
}

const kindOrder = { number: 0, date: 1, text: 2, empty: 3 };

export function tableRowOrder(rows: TableRow[], query: string, sort: TableSort | undefined) {
  const match = normalizeTableFilter(query);
  const indices = rows.flatMap((row, index) => !match || [row.label, ...row.values].some((value) =>
    normalizeTableFilter(String(value)).includes(match)) ? [index] : []);
  if (!sort) return indices;
  const cells = rows.map(({ label, values }) =>
    parseTableValue(String((sort.column === 0 ? label : values[sort.column - 1]) ?? "")));
  return indices.sort((left, right) => {
    const a = cells[left]!;
    const b = cells[right]!;
    if (a.kind === "empty" || b.kind === "empty") return kindOrder[a.kind] - kindOrder[b.kind];
    let compared = kindOrder[a.kind] - kindOrder[b.kind];
    if (a.kind === "text" && b.kind === "text") compared = collator.compare(a.value, b.value);
    if (a.kind === b.kind && typeof a.value === "number" && typeof b.value === "number") compared = a.value - b.value;
    return (sort.direction === "ascending" ? compared : -compared) || left - right;
  });
}

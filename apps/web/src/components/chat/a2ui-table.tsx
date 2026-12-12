import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { IconArrowDown, IconArrowUp, IconArrowsSort, IconDownload } from "@tabler/icons-react";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

const rowEstimate = 44;
const overscan = 280;
const filterThreshold = 8;
const plainNumber = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?$/i;
const formattedNumber = /^[+-]?\s*[$€£¥₫]?\s*[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?%?$/;
// "1.200" alone may be a decimal, so dots group digits only when repeated or before a dong sign.
const dottedNumber = /^[+-]?(?:\d{1,3}(?:\.\d{3}){2,}|\d{1,3}(?:\.\d{3})*(?=\s*(?:₫|đ|vnd)$))(?:\s*(?:₫|đ|vnd))?$/i;
const collator = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });
type Cell = string | number;
type Row = { label: string; values: Cell[] };
type Sort = { column: number; direction: "ascending" | "descending" };

function numberIn(text: string) {
  if (dottedNumber.test(text)) return Number(text.replace(/[^\d+-]/g, ""));
  if (!plainNumber.test(text) && !formattedNumber.test(text)) return;
  const value = Number(text.replace(/[$€£¥₫,%\s]/g, ""));
  return Number.isFinite(value) ? value : undefined;
}

export function tableRowOrder(rows: Row[], query: string, sort: Sort | undefined) {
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

export function tableCsv(columns: string[], rows: Row[], order: number[]) {
  const encode = (cells: Cell[]) => cells.map((cell) => {
    const text = String(cell);
    const formulaPrefix = /^[=+\-@]/.test(text.trimStart()) || /^[\t\r]/.test(text);
    const numeric = plainNumber.test(text) && Number.isFinite(Number(text));
    const escaped = formulaPrefix && !numeric ? `'${text}` : text;
    return `"${escaped.replaceAll('"', '""')}"`;
  }).join(",");
  return [encode(columns), ...order.map((index) => encode([rows[index]!.label, ...rows[index]!.values]))].join("\r\n");
}

function downloadCsv(title: string, csv: string) {
  // Excel reads a CSV file as UTF-8 only when it starts with a byte order mark.
  const url = URL.createObjectURL(new Blob(["\uFEFF", csv], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `${title.replace(/[^\p{L}\p{N} _-]/gu, "_").slice(0, 80)}.csv`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

export default function DataTable({ title, columns, rows, renderRow }: {
  title: string; columns: string[]; rows: Row[]; renderRow: (index: number, position: number) => ReactNode;
}) {
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<Sort>();
  const filterable = rows.length > filterThreshold;
  const order = useMemo(() => tableRowOrder(rows, filterable ? query : "", sort), [rows, filterable, query, sort]);
  const count = order.length;
  const scroller = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLTableSectionElement>(null);
  const measured = useRef(new Map<number, number>());
  const [, remeasure] = useState(0);
  const [top, setTop] = useState(0);
  const [height, setHeight] = useState(360);
  const offset = [0];
  for (const index of order) offset.push(offset.at(-1)! + (measured.current.get(index) ?? rowEstimate));
  const total = offset[count]!;
  const start = Math.max(0, offset.findIndex((y) => y >= Math.min(top, total) - overscan) - 1);
  const end = offset.findIndex((y) => y >= top + height + overscan);
  const last = end < 0 ? count : end;

  function resetScroll() {
    if (scroller.current) scroller.current.scrollTop = 0;
    setTop(0);
  }

  function sortBy(column: number) {
    resetScroll();
    setSort(sort?.column !== column ? { column, direction: "ascending" }
      : sort.direction === "ascending" ? { column, direction: "descending" } : undefined);
  }

  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setHeight(element.clientHeight));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    if (!body.current || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      let changed = false;
      for (const entry of entries) {
        const index = Number(entry.target.getAttribute("data-row"));
        const size = entry.target.getBoundingClientRect().height;
        if (size > 0 && measured.current.get(index) !== size) {
          measured.current.set(index, size);
          changed = true;
        }
      }
      if (changed) remeasure((value) => value + 1);
    });
    for (const row of body.current.querySelectorAll("tr[data-row]")) observer.observe(row);
    return () => observer.disconnect();
  }, [start, last, renderRow]);

  function spacer(size: number) {
    return size > 0 && <tr aria-hidden="true"><td colSpan={columns.length} style={{ height: size }} /></tr>;
  }

  return <div className="min-w-0 space-y-2">
    <div className="flex flex-wrap items-center gap-2">
      {filterable && <Input type="search" aria-label={`Filter ${title}`} placeholder="Filter rows" value={query}
        className="flex-[1_1_9rem]"
        onChange={(event) => { resetScroll(); setQuery(event.target.value); }} />}
      <Button size="sm" variant="outline" className="h-auto min-h-7 max-w-full whitespace-normal"
        onClick={() => downloadCsv(title, tableCsv(columns, rows, order))}>
        <IconDownload aria-hidden="true" /> Download CSV
      </Button>
    </div>
    {filterable && query.trim() && <p role="status" className="text-xs text-muted-foreground">{count} matching rows</p>}
    <div ref={scroller} onScroll={(event) => setTop(event.currentTarget.scrollTop)} role="region" aria-label={title} tabIndex={0}
      className="max-h-96 overflow-auto rounded-md border border-border focus-visible:outline-2 focus-visible:outline-ring">
      <table aria-rowcount={count + 1} className="w-full table-fixed border-separate border-spacing-0 text-left text-sm"
        style={{ minWidth: `${columns.length * 6.5}rem` }}>
        <caption className="sr-only">{title}</caption>
        <thead className="sticky top-0 z-10 bg-muted text-muted-foreground">
          <tr aria-rowindex={1}>
            {columns.map((label, index) => {
              const direction = sort?.column === index ? sort.direction : undefined;
              const Icon = direction === "ascending" ? IconArrowUp : direction === "descending" ? IconArrowDown : IconArrowsSort;
              return <th key={index} scope="col" aria-sort={direction} className="font-medium wrap-anywhere">
                <button type="button" className="flex w-full items-center justify-between gap-1 px-3 py-2 text-left focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
                  onClick={() => sortBy(index)}>{label}<Icon aria-hidden="true" className="size-3.5 shrink-0" /></button>
              </th>;
            })}
          </tr>
        </thead>
        <tbody ref={body}>
          {spacer(offset[start]!)}
          {order.slice(start, last).map((index, position) => renderRow(index, start + position))}
          {spacer(total - offset[last]!)}
        </tbody>
      </table>
    </div>
  </div>;
}

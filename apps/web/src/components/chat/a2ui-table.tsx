import { plainTableNumber, tableRowOrder, type TableRow, type TableSort } from "@ownbot/client-core";
import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { IconArrowDown, IconArrowUp, IconArrowsSort, IconDownload } from "@tabler/icons-react";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { PageControls, useVisualPages } from "./a2ui-extras";

const rowEstimate = 44;
const overscan = 280;
const filterThreshold = 8;
export { tableRowOrder };

export function tableCsv(columns: string[], rows: TableRow[], order: number[]) {
  const encode = (cells: TableRow["values"]) => cells.map((cell) => {
    const text = String(cell);
    const formulaPrefix = /^[=+\-@]/.test(text.trimStart()) || /^[\t\r]/.test(text);
    const numeric = plainTableNumber.test(text) && Number.isFinite(Number(text));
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

export default function DataTable({ title, columns, rows, renderRow, pageSize }: {
  title: string; columns: string[]; rows: TableRow[]; renderRow: (index: number, position: number) => ReactNode; pageSize?: number | undefined;
}) {
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<TableSort>();
  const filterable = rows.length > filterThreshold;
  const order = useMemo(() => tableRowOrder(rows, filterable ? query : "", sort), [rows, filterable, query, sort]);
  const pages = useVisualPages(order.length, pageSize);
  const visible = order.slice(pages.start, pages.end);
  const count = visible.length;
  const scroller = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLTableSectionElement>(null);
  const measured = useRef(new Map<number, number>());
  const [, remeasure] = useState(0);
  const [top, setTop] = useState(0);
  const [height, setHeight] = useState(360);
  const offset = [0];
  for (const index of visible) offset.push(offset.at(-1)! + (measured.current.get(index) ?? rowEstimate));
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
    pages.select(0);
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
  }, [start, last, pages.page, renderRow]);

  function spacer(size: number) {
    return size > 0 && <tr aria-hidden="true"><td colSpan={columns.length} style={{ height: size }} /></tr>;
  }

  return <div className="min-w-0 space-y-2">
    <div className="flex flex-wrap items-center gap-2">
      {filterable && <Input type="search" aria-label={`Filter ${title}`} placeholder="Filter rows" value={query}
        className="flex-[1_1_9rem]"
        onChange={(event) => { resetScroll(); pages.select(0); setQuery(event.target.value); }} />}
      <Button size="sm" variant="outline" className="h-auto min-h-7 max-w-full whitespace-normal"
        onClick={() => downloadCsv(title, tableCsv(columns, rows, order))}>
        <IconDownload aria-hidden="true" /> Download CSV
      </Button>
    </div>
    {filterable && query.trim() && <p role="status" className="text-xs text-muted-foreground">{order.length} matching rows</p>}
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
                  aria-label={label ? undefined : "Sort by row name"} onClick={() => sortBy(index)}>{label}<Icon aria-hidden="true" className="size-3.5 shrink-0" /></button>
              </th>;
            })}
          </tr>
        </thead>
        <tbody ref={body}>
          {spacer(offset[start]!)}
          {visible.slice(start, last).map((index, position) => renderRow(index, start + position))}
          {spacer(total - offset[last]!)}
        </tbody>
      </table>
    </div>
    <PageControls pages={{ ...pages, select: (page) => { resetScroll(); pages.select(page); } }} />
  </div>;
}
